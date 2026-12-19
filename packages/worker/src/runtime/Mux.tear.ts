/**
 * A Tear model of the channel's multiplexer and the worker's link over it:
 * the worker's real `Link` (its persistent calls socket, redial and ping
 * timeout) joined by an in-memory socket pair to a server end made the way
 * the server's is, with `openLink` and a stock `RpcClient` and `RpcServer`
 * on each side. Seeded, overlapping actions: a call each way, a stream each
 * way, a typed error, a call that never returns, dropping the link from
 * either end with calls in flight, a half-open link (one end stops reading),
 * an unreachable server, and the clock moving so pings time out and the link
 * redials. The test clock is set before anything that forks a timer, and the
 * link's jitter reads a `Random` seeded by the trial.
 *
 * It checks that every call ends in its own answer or `RpcClientError`, never
 * another call's, and one that's still waiting is on a half-open or live link;
 * that an answer came over the link the call was made on, never an older one;
 * that on an epoch nothing disturbed, every call is answered, in both
 * directions, after any number of reconnects; that a call made while
 * disconnected fails at once; and that a handler whose caller's link dropped
 * is interrupted, while one on a live link isn't.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { makeLinkServer, openLink } from "@upkeep/api/mux";
import type { Json } from "@upkeep/api/ids";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Predicate,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import {
  Rpc,
  RpcClient,
  RpcGroup,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { Socket, SocketServer } from "effect/socket";
import * as Link from "./Link.ts";
import { build, clockFrom, newNet, type Net, type Pair } from "./testing.ts";

type Side = "W" | "S";

type Kind = "echo" | "count" | "boom" | "hang";

class Boom extends Schema.TaggedError<Boom>()("Boom", { n: Schema.Int }) {}

const Answer = Schema.Struct({
  n: Schema.Int,
  from: Schema.Literals(["W", "S"]),
  epoch: Schema.Int,
});

const Calls = RpcGroup.make(
  Rpc.make("echo", {
    payload: Schema.Struct({ n: Schema.Int }),
    success: Answer,
  }),
  Rpc.make("count", {
    payload: Schema.Struct({ n: Schema.Int }),
    success: Schema.Int,
    stream: true,
  }),
  Rpc.make("boom", {
    payload: Schema.Struct({ n: Schema.Int }),
    success: Schema.Void,
    error: Boom,
  }),
  Rpc.make("hang", {
    payload: Schema.Struct({ n: Schema.Int }),
    success: Schema.Void,
  }),
);

type CallsClient = RpcClient.FromGroup<typeof Calls, RpcClientError>;

class WorkerClient extends Context.Service<WorkerClient, CallsClient>()(
  "@upkeep/worker/runtime/Mux.tear/WorkerClient",
) {}

type Status = "pending" | "ok" | "fail";

interface CallRecord {
  readonly id: number;
  readonly kind: Kind;
  readonly from: Side;
  /** The link the call was made on. */
  readonly epoch: number;
  /** Whether the caller thought it had a link. */
  readonly up: boolean;
  status: Status;
  /** The failure's tag, or `ok`. */
  detail: string;
  got: Json;
}

interface App {
  readonly scope: Scope.Closeable;
  readonly ctx: Context.Context<WorkerClient | Link.Link>;
  readonly net: Net;
  readonly calls: Array<CallRecord>;
  readonly started: Set<string>;
  readonly interrupted: Set<string>;
  readonly unstable: Set<number>;
  readonly muted: Set<number>;
  /** How long each link has been half-open, in ms of the test clock, from when it was muted. */
  readonly mutedFor: Map<number, number>;
  wEpoch: number;
  server: { readonly epoch: number; readonly client: CallsClient } | null;
}

type Act =
  | { op: "call"; from: Side; kind: Kind }
  | { op: "drop"; by: Side }
  | { op: "mute"; end: "worker" | "server" | null }
  | { op: "tick"; ms: number }
  | { op: "reach"; on: boolean };

interface View {
  readonly id: number;
  readonly kind: Kind;
  readonly from: Side;
  readonly epoch: number;
  readonly up: boolean;
  readonly status: Status;
  readonly detail: string;
  readonly got: Json;
}

interface Snap {
  readonly epoch: number;
  readonly up: boolean;
  readonly reachable: boolean;
  readonly serverUp: boolean;
  readonly open: ReadonlyArray<boolean>;
  readonly calls: ReadonlyArray<View>;
  readonly started: ReadonlyArray<string>;
  readonly interrupted: ReadonlyArray<string>;
  readonly unstable: ReadonlyArray<number>;
  readonly muted: ReadonlyArray<number>;
  readonly mutedFor: ReadonlyArray<readonly [number, number]>;
}

const start = Date.parse("2026-03-10T12:00:00Z");

const other = (side: Side): Side => (side === "W" ? "S" : "W");

const countOf = (id: number) => id % 4;

const tagOf = (cause: Cause.Cause<unknown>) => {
  const failure = cause.reasons.find(Cause.isFailReason);

  if (failure !== undefined)
    return Predicate.hasProperty(failure.error, "_tag")
      ? String(failure.error._tag)
      : "unknown-failure";

  return cause.reasons.some(Cause.isDieReason) ? "defect" : "interrupted";
};

const handlers = (app: () => App, side: Side, epochOf: () => number) =>
  Calls.toLayer({
    echo: ({ n }) => Effect.sync(() => ({ n, from: side, epoch: epochOf() })),
    count: ({ n }) =>
      Stream.fromIterable(
        Array.from({ length: countOf(n) }, (_, index) => index),
      ).pipe(Stream.tap(() => Effect.yieldNow)),
    boom: ({ n }) => Effect.fail(new Boom({ n })),
    hang: ({ n }) =>
      Effect.sync(() => app().started.add(`${side}:${n}`)).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => app().interrupted.add(`${side}:${n}`)),
        ),
      ),
  });

/** The server's end of one link, made as the server's channel route will: `openLink`, a stock `RpcServer` and `RpcClient`. */
const serveLink = (app: () => App, pair: Pair, epoch: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const link = yield* openLink(pair.server, "S");
      const { server, accept } = yield* makeLinkServer;

      yield* Layer.build(
        RpcServer.layer(Calls).pipe(
          Layer.provide(RpcServer.layerProtocolSocketServer),
          Layer.provide(Layer.succeed(SocketServer.SocketServer, server)),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(handlers(app, "S", () => epoch)),
        ),
      );

      yield* accept(link);

      const protocol = yield* Layer.build(
        RpcClient.layerProtocolSocket({
          retryPolicy: Schedule.recurs(0),
          pingInterval: "5 seconds",
          onPingTimeout: pair.close,
        }).pipe(
          Layer.provide(Layer.succeed(Socket.Socket, link.calls)),
          Layer.provide(RpcSerialization.layerJson),
        ),
      );

      const client = yield* RpcClient.make(Calls).pipe(
        Effect.provide(protocol),
      );

      app().server = { epoch, client };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (app().server?.epoch === epoch) app().server = null;
        }),
      );

      yield* link.closed;
    }),
  );

const makeApp = async (seed: string): Promise<App> => {
  const scope = Scope.makeUnsafe();
  const net = await Effect.runPromise(newNet);
  let current: App | undefined;

  const app = () => {
    if (current === undefined) throw new Error("The app isn't open yet");

    return current;
  };

  const tracked = Layer.effectDiscard(
    Effect.gen(function* () {
      const link = yield* Link.Link;

      yield* link.ups.pipe(
        Stream.runForEach((up) =>
          Effect.sync(() => {
            app().wEpoch = up.id;
          }),
        ),
        Effect.forkScoped,
      );
    }),
  );

  const worker = Layer.mergeAll(
    Layer.effect(WorkerClient, RpcClient.make(Calls)).pipe(
      Layer.provide(Link.layerProtocol),
    ),
    RpcServer.layer(Calls).pipe(
      Layer.provide(Link.layerServe),
      Layer.provide(handlers(app, "W", () => app().wEpoch)),
    ),
    tracked,
  ).pipe(
    Layer.provideMerge(Link.layerDial(net.dial)),
    Layer.provideMerge(clockFrom(start)),
  );

  const ctx = await build(worker, scope, seed);

  current = {
    scope,
    ctx,
    net,
    calls: [],
    started: new Set(),
    interrupted: new Set(),
    unstable: new Set(),
    muted: new Set(),
    mutedFor: new Map(),
    wEpoch: 0,
    server: null,
  };

  const acceptor = Effect.gen(function* () {
    while (true) {
      const { pair, epoch } = yield* Queue.take(net.accepted);

      yield* Effect.forkIn(serveLink(app, pair, epoch), scope);
    }
  });

  Effect.runFork(Effect.forkIn(acceptor, scope));

  return current;
};

const run = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, WorkerClient | Link.Link>,
) => Effect.runPromiseExit(Effect.provide(effect, app.ctx));

const summary = (app: App) =>
  JSON.stringify([
    app.calls.map((call) => call.status),
    app.net.pairs.map((pair) => pair.isClosed()),
    app.wEpoch,
    app.server?.epoch ?? 0,
    app.started.size,
    app.interrupted.size,
  ]);

/** Lets every fiber that can run do so, until nothing changes for a while. */
const settle = async (app: App) => {
  let stable = 0;
  let seen = "";

  for (let turn = 0; turn < 400 && stable < 25; turn++) {
    await run(app, Effect.yieldNow);

    const now = summary(app);

    if (now === seen) stable += 1;
    else {
      stable = 0;
      seen = now;
    }
  }
};

const latest = (app: App) => app.net.pairs.at(-1);

const launch = (app: App, record: CallRecord) => {
  const finish = (status: Status, detail: string, got: Json) => {
    record.status = status;
    record.detail = detail;
    record.got = got;
  };

  const call =
    record.from === "W"
      ? Effect.gen(function* () {
          const client = yield* WorkerClient;

          switch (record.kind) {
            case "echo":
              return yield* client.echo({ n: record.id });
            case "count":
              return Array.from(
                yield* Stream.runCollect(client.count({ n: record.id })),
              );
            case "boom":
              return yield* client.boom({ n: record.id });
            case "hang":
              return yield* client.hang({ n: record.id });
          }
        })
      : Effect.gen(function* () {
          const client = app.server?.client;

          if (client === undefined) return yield* Effect.die("no server link");

          switch (record.kind) {
            case "echo":
              return yield* client.echo({ n: record.id });
            case "count":
              return Array.from(
                yield* Stream.runCollect(client.count({ n: record.id })),
              );
            case "boom":
              return yield* client.boom({ n: record.id });
            case "hang":
              return yield* client.hang({ n: record.id });
          }
        });

  Effect.runFork(
    Effect.provide(call, app.ctx).pipe(
      Effect.matchCause({
        onSuccess: (got) => finish("ok", "ok", got ?? null),
        onFailure: (cause) => finish("fail", tagOf(cause), null),
      }),
    ),
  );
};

const meshHost = host<App, Act, string, Snap>({
  open: (ctx) => makeApp(ctx.seed.toString()),
  act: async (app, a) => {
    switch (a.op) {
      case "call": {
        const epoch = a.from === "W" ? app.wEpoch : (app.server?.epoch ?? 0);

        if (a.from === "S" && app.server === null) return "skipped";

        const up =
          a.from === "W"
            ? await run(
                app,
                Effect.flatMap(Link.Link, (link) => link.isUp),
              ).then((exit) => Exit.isSuccess(exit) && exit.value)
            : true;

        const record: CallRecord = {
          id: app.calls.length + 1,
          kind: a.kind,
          from: a.from,
          epoch,
          up,
          status: "pending",
          detail: "pending",
          got: null,
        };

        app.calls.push(record);
        launch(app, record);
        await settle(app);

        return `call ${record.id}`;
      }

      case "drop": {
        const pair = latest(app);

        if (pair === undefined || pair.isClosed()) return "skipped";

        app.unstable.add(app.net.pairs.length);

        if (a.by === "S") await Effect.runPromise(pair.close);
        else
          await run(
            app,
            Effect.flatMap(Link.Link, (link) => link.drop),
          );

        await settle(app);

        return "dropped";
      }

      case "mute": {
        const pair = latest(app);

        if (pair === undefined || pair.isClosed()) return "skipped";

        pair.mute(a.end);

        if (a.end === null) app.mutedFor.delete(app.net.pairs.length);
        else {
          app.unstable.add(app.net.pairs.length);
          app.muted.add(app.net.pairs.length);
          app.mutedFor.set(
            app.net.pairs.length,
            app.mutedFor.get(app.net.pairs.length) ?? 0,
          );
        }

        await settle(app);

        return "muted";
      }

      case "tick": {
        // Time moves a second at a time, with the frames in flight delivered between,
        // as they are in life; one jump would time out a ping before its pong could arrive
        for (let second = 0; second < a.ms / 1_000; second++) {
          await Effect.runPromise(
            Effect.provide(TestClock.adjust(1_000), app.ctx),
          );
          await settle(app);

          for (const [epoch, ms] of app.mutedFor)
            if (app.net.pairs[epoch - 1]?.isClosed() === false)
              app.mutedFor.set(epoch, ms + 1_000);
        }

        return "ticked";
      }

      case "reach": {
        app.net.reachable = a.on;

        return "reach";
      }
    }
  },
  observe: async (app): Promise<Snap> => {
    await settle(app);

    const link = await run(
      app,
      Effect.flatMap(Link.Link, (l) => l.isUp),
    );

    return {
      epoch: app.net.pairs.length,
      up: Exit.isSuccess(link) && link.value,
      reachable: app.net.reachable,
      serverUp: app.server !== null,
      open: app.net.pairs.map((pair) => !pair.isClosed()),
      calls: app.calls.map((call) => ({ ...call })),
      started: [...app.started],
      interrupted: [...app.interrupted],
      unstable: [...app.unstable],
      muted: [...app.muted],
      mutedFor: [...app.mutedFor],
    };
  },
  close: (app) => Effect.runPromise(Scope.close(app.scope, Exit.void)),
});

const ticks = [1_000, 6_000, 31_000] as const;

export default test<Act, undefined, { mesh: typeof meshHost }>({
  id: "worker-link",
  maxSteps: 16,
  concurrency: 2,
  hosts: { mesh: meshHost },
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.mesh;
    const calls = snap?.calls.length ?? 0;

    const kinds: ReadonlyArray<Kind> = [
      "echo",
      "echo",
      "count",
      "boom",
      "hang",
    ];

    const make: Array<Choice<Act>> =
      calls >= 12
        ? []
        : kinds.flatMap((kind) => [
            choice<Act>({ op: "call", from: "W", kind }, 3),
            ...(snap?.serverUp === true
              ? [choice<Act>({ op: "call", from: "S", kind }, 2)]
              : []),
          ]);

    return [
      ...make,
      choice<Act>({ op: "drop", by: "W" }),
      choice<Act>({ op: "drop", by: "S" }),
      choice<Act>({ op: "mute", end: "worker" }),
      choice<Act>({ op: "mute", end: "server" }),
      choice<Act>({ op: "mute", end: null }),
      ...ticks.map((ms) => choice<Act>({ op: "tick", ms }, 2)),
      choice<Act>({ op: "reach", on: false }),
      choice<Act>({ op: "reach", on: true }),
    ];
  },
  act(w, a) {
    w.hosts.mesh.send(a);
  },
  check(w) {
    const snap = w.snapshots.mesh;

    const openAt = (epoch: number) => snap.open[epoch - 1] === true;

    for (const [epoch, ms] of snap.mutedFor)
      if (ms >= 30_000)
        assert(
          !openAt(epoch),
          "a-half-open-link-is-dropped",
          `epoch ${epoch} was half-open for ${ms / 1_000}s and is still open`,
        );

    for (const call of snap.calls) {
      const label = `call ${call.id} (${call.kind} from ${call.from}, epoch ${call.epoch})`;

      if (call.status === "ok") {
        assert(
          call.kind !== "boom" && call.kind !== "hang",
          "only-answers-that-exist",
          label,
        );

        if (call.kind === "echo")
          expect(call.got, `${label} gets its own answer`).toEqual({
            n: call.id,
            from: other(call.from),
            epoch: call.epoch,
          });

        if (call.kind === "count")
          expect(call.got, `${label} gets its own stream`).toEqual(
            Array.from({ length: countOf(call.id) }, (_, index) => index),
          );
      }

      if (call.status === "fail") {
        const typed = call.kind === "boom" && call.detail === "Boom";

        assert(
          typed || call.detail === "RpcClientError",
          "failures-are-typed-or-a-dropped-link",
          `${label} failed as ${call.detail}`,
        );

        if (call.kind === "hang")
          assert(
            !openAt(call.epoch) || !call.up,
            "a-hanging-call-fails-only-with-its-link",
            label,
          );
      }

      if (call.status === "pending") {
        const waitingOnALink =
          call.up &&
          openAt(call.epoch) &&
          (call.kind === "hang" || snap.muted.includes(call.epoch));

        assert(
          waitingOnALink,
          "every-call-ends-or-waits-on-a-live-link",
          label,
        );
      }

      if (call.from === "W" && !call.up)
        assert(
          call.status === "fail",
          "disconnected-calls-fail-at-once",
          label,
        );

      if (
        call.up &&
        call.kind !== "hang" &&
        !snap.unstable.includes(call.epoch)
      )
        assert(
          call.status === "ok" ||
            (call.kind === "boom" && call.detail === "Boom"),
          "an-undisturbed-link-answers-both-ways",
          `${label} is ${call.status} ${call.detail}`,
        );

      if (call.kind === "hang" && call.up) {
        const answering = `${other(call.from)}:${call.id}`;

        if (!openAt(call.epoch)) {
          assert(
            call.status === "fail" && call.detail === "RpcClientError",
            "a-dropped-link-ends-a-hanging-call",
            label,
          );

          if (snap.started.includes(answering))
            assert(
              snap.interrupted.includes(answering),
              "a-handler-whose-caller-dropped-is-interrupted",
              label,
            );
        } else
          assert(
            !snap.interrupted.includes(answering),
            "a-handler-on-a-live-link-keeps-running",
            label,
          );
      }
    }
  },
});
