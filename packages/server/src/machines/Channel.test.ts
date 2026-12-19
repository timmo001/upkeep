/**
 * The worker channel's server end over a real socket: the real route on
 * `BunHttpServer` at a spare port, the real `Channel` and `Machines.Service`
 * over an in-memory store, and a stand-in worker dialling it with a real
 * WebSocket and its login header, through the real mux. It checks a typed
 * call and a streamed response each way; that a call in flight when the
 * socket drops fails with `RpcClientError` on both sides and is interrupted
 * on the far one; that after a redial the server's client is the new one and
 * the old link's late reply never arrives; that a worker on another protocol
 * or naming another machine than its token is refused and stays unusable;
 * that two machines' connections stay apart; and that the route refuses a
 * missing or wrong token.
 */
import { expect, test } from "bun:test";
import { BunHttpServer } from "@effect/platform-bun";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { ProtocolMismatch, WrongMachine } from "@upkeep/api/machines/Schema";
import {
  authHeader,
  bearer,
  channelPath,
  protocol,
} from "@upkeep/api/protocol";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  type Scope,
  Stream,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { Socket } from "effect/socket";
import { Channel } from "./Channel.ts";
import { route } from "./Http.ts";
import {
  layer,
  machineId,
  runId,
  sayHello,
  serverHooks,
  standIn,
  TestRpcs,
  type ServerHooks,
  until,
  type WorkerHooks,
} from "./testing.ts";

const server = (hooks: ServerHooks) =>
  HttpRouter.serve(route(TestRpcs), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provideMerge(layer(hooks)),
    Layer.provideMerge(BunHttpServer.layerTest),
  );

type Env = Layer.Success<ReturnType<typeof server>>;

interface Ctx {
  readonly base: string;
  readonly hooks: ServerHooks;
}

const run = <A, E>(
  body: (ctx: Ctx) => Effect.Effect<A, E, Env | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;
        const context = yield* Layer.build(server(hooks));

        return yield* HttpServer.addressFormattedWith((base) =>
          body({ base, hooks }),
        ).pipe(Effect.provideContext(context));
      }),
    ),
  );

const issue = (machine: string) =>
  Effect.gen(function* () {
    const infra = yield* Infra;

    const issued = yield* infra.issueToken({
      name: `worker-${machine}`,
      scope: "worker",
      machine: machineId(machine),
    });

    return Redacted.value(issued.secret);
  });

const webSocketConstructor = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => Reflect.construct(globalThis.WebSocket, [url, options]),
);

/** A stand-in worker dialling the route with a real WebSocket and `secret` as its login. */
const dial = (
  ctx: Ctx,
  secret: string,
  machine: string,
  hooks: WorkerHooks = {},
) =>
  Effect.gen(function* () {
    const url = new URL(channelPath, ctx.base.replace(/^http/, "ws")).href;
    const make = yield* Socket.WebSocketConstructor;

    const socket = yield* Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.sync(() =>
          make(url, { headers: { [authHeader]: bearer(secret) } }),
        ),
        (ws) => Effect.sync(() => ws.close(1000)),
      ),
      { disableReconnects: true },
    );

    return yield* standIn(socket, machineId(machine), hooks);
  }).pipe(Effect.provide(webSocketConstructor));

const watching = Effect.gen(function* () {
  const channel = yield* Channel;
  const seen = yield* Ref.make<ReadonlyArray<string>>([]);

  yield* channel.changes.pipe(
    Stream.runForEach((change) =>
      Ref.update(seen, (all) => [
        ...all,
        `${change.machine}:${change.connected ? "up" : "down"}`,
      ]),
    ),
    Effect.forkScoped,
  );

  yield* Effect.sleep("20 millis");

  return seen;
});

test("a typed call and a streamed response each way, and a hello that makes the connection usable", async () => {
  const result = await run((ctx) =>
    Effect.gen(function* () {
      const channel = yield* Channel;
      const secret = yield* issue("box");
      const seen = yield* watching;
      const worker = yield* dial(ctx, secret, "box");

      const whoami = yield* worker.server["test.whoami"]({ text: "hi" });

      const counted = yield* worker.server["test.count"]({ n: 3 }).pipe(
        Stream.runCollect,
      );

      const before = yield* channel.worker(machineId("box"));
      const welcome = yield* sayHello(worker);

      const after = yield* until(
        channel.worker(machineId("box")),
        Option.isSome,
      );

      const client = Option.getOrThrow(after);
      const described = yield* client["worker.describe"]();

      const lines = yield* client["worker.followRun"]({
        run: runId("run_1"),
      }).pipe(Stream.runCollect);

      return {
        whoami,
        counted,
        before: Option.isSome(before),
        welcome,
        described: String(described.machine),
        lines: lines.map((line) => line.line),
        seen: yield* Ref.get(seen),
      };
    }),
  );

  expect(result.whoami).toBe("box:hi");
  expect(result.counted).toEqual([1, 2, 3]);
  expect(result.before).toBe(false);
  expect(result.welcome).toMatchObject({
    machine: "box",
    placement: {
      lanes: 2,
      takesRuns: true,
      takesSessions: true,
      herdrHome: false,
    },
  });
  expect(result.described).toBe("box");
  expect(result.lines).toEqual(["one", "two", "three"]);
  expect(result.seen).toEqual(["box:up"]);
});

test("a call in flight when the socket drops fails with RpcClientError on both sides and is interrupted on the far one", async () => {
  const result = await run((ctx) =>
    Effect.gen(function* () {
      const channel = yield* Channel;
      const secret = yield* issue("box");
      const seen = yield* watching;
      const cancelStarted = yield* Deferred.make<void>();
      const cancelInterrupted = yield* Deferred.make<void>();

      const worker = yield* dial(ctx, secret, "box", {
        cancelStarted,
        cancelInterrupted,
      });

      yield* sayHello(worker);

      const client = Option.getOrThrow(
        yield* until(channel.worker(machineId("box")), Option.isSome),
      );

      const toWorker = yield* Effect.forkScoped(
        Effect.flip(client["worker.cancelRun"]({ run: runId("run_1") })),
      );

      const toServer = yield* Effect.forkScoped(
        Effect.flip(worker.server["test.hang"]()),
      );

      yield* Deferred.await(cancelStarted);
      yield* Deferred.await(ctx.hooks.hung);
      yield* worker.drop;

      const serverSide = yield* Fiber.join(toWorker);
      const workerSide = yield* Fiber.join(toServer);

      yield* Deferred.await(cancelInterrupted);
      yield* Deferred.await(ctx.hooks.interrupted);

      const gone = yield* until(
        channel.worker(machineId("box")),
        Option.isNone,
      );

      const late = yield* Effect.flip(client["worker.describe"]());

      return {
        serverSide: serverSide._tag,
        workerSide: workerSide._tag,
        gone: Option.isNone(gone),
        late: late._tag,
        connected: yield* channel.connected,
        seen: yield* until(Ref.get(seen), (all) => all.length >= 2),
      };
    }),
  );

  expect(result.serverSide).toBe("RpcClientError");
  expect(result.workerSide).toBe("RpcClientError");
  expect(result.gone).toBe(true);
  expect(result.late).toBe("RpcClientError");
  expect(result.connected).toEqual([]);
  expect(result.seen).toEqual(["box:up", "box:down"]);
});

test("after a redial the server's client for the machine is the new one, and the old link's late reply never arrives", async () => {
  const result = await run((ctx) =>
    Effect.gen(function* () {
      const channel = yield* Channel;
      const log = yield* Log;
      const secret = yield* issue("box");
      const seen = yield* watching;
      const gate = yield* Deferred.make<void>();

      const first = yield* dial(ctx, secret, "box", { gate, version: "first" });

      yield* sayHello(first);

      const oldClient = Option.getOrThrow(
        yield* until(channel.worker(machineId("box")), Option.isSome),
      );

      const held = yield* Effect.forkScoped(
        Effect.flip(oldClient["worker.describe"]()),
      );

      const second = yield* dial(ctx, secret, "box", { version: "second" });

      yield* sayHello(second);

      const newClient = Option.getOrThrow(
        yield* until(
          channel.worker(machineId("box")),
          (found) => Option.isSome(found) && found.value !== oldClient,
        ),
      );

      const settled = yield* Fiber.join(held);

      // The old stand-in now answers; its writer is on a dead link
      yield* Deferred.succeed(gate, undefined);
      yield* Effect.sleep("50 millis");

      const described = yield* newClient["worker.describe"]();
      const stale = yield* Effect.flip(oldClient["worker.describe"]());
      const entries = yield* log.read({ limit: 10, kinds: ["system"] });

      return {
        same: newClient === oldClient,
        settled: settled._tag,
        described: described.version,
        stale: stale._tag,
        firstOpen: yield* until(
          Effect.sync(() => first.link.isOpen()),
          (open) => !open,
        ),
        connected: (yield* channel.connected).map(String),
        seen: yield* until(Ref.get(seen), (all) => all.length >= 3),
        rows: entries.entries
          .toReversed()
          .map(({ text, notable }) => ({ text, notable })),
      };
    }),
  );

  expect(result.same).toBe(false);
  expect(result.settled).toBe("RpcClientError");
  expect(result.described).toBe("second");
  expect(result.stale).toBe("RpcClientError");
  expect(result.firstOpen).toBe(false);
  expect(result.connected).toEqual(["box"]);
  expect(result.seen).toEqual(["box:up", "box:down", "box:up"]);
  expect(result.rows).toEqual([
    { text: "box connected (version 1.0.0)", notable: true },
    { text: "box connected (version 1.0.0)", notable: false },
  ]);
});

test("a worker on another protocol is refused and stays unusable, and a hello naming another machine than the token is refused with WrongMachine", async () => {
  const result = await run((ctx) =>
    Effect.gen(function* () {
      const channel = yield* Channel;
      const boxSecret = yield* issue("box");
      const worker = yield* dial(ctx, boxSecret, "box");

      const stale = yield* Effect.flip(
        sayHello(worker, { protocol: protocol - 1 }),
      );

      const other = yield* Effect.flip(
        sayHello(worker, { machine: machineId("other") }),
      );

      const stillTalking = yield* worker.server["test.whoami"]({
        text: "still",
      });

      yield* Effect.sleep("30 millis");

      return {
        stale,
        other,
        stillTalking,
        usable: Option.isSome(yield* channel.worker(machineId("box"))),
        otherUsable: Option.isSome(yield* channel.worker(machineId("other"))),
        connected: yield* channel.connected,
      };
    }),
  );

  expect(result.stale).toEqual(
    new ProtocolMismatch({ server: protocol, worker: protocol - 1 }),
  );
  expect(result.other).toEqual(
    new WrongMachine({ login: machineId("box"), hello: machineId("other") }),
  );
  expect(result.stillTalking).toBe("box:still");
  expect(result.usable).toBe(false);
  expect(result.otherUsable).toBe(false);
  expect(result.connected).toEqual([]);
});

test("two machines' connections stay apart", async () => {
  const result = await run((ctx) =>
    Effect.gen(function* () {
      const channel = yield* Channel;
      const aSecret = yield* issue("alpha");
      const bSecret = yield* issue("beta");
      const a = yield* dial(ctx, aSecret, "alpha");
      const b = yield* dial(ctx, bSecret, "beta");

      yield* sayHello(a);
      yield* sayHello(b);

      yield* until(channel.connected, (all) => all.length === 2);

      const whoA = yield* a.server["test.whoami"]({ text: "x" });
      const whoB = yield* b.server["test.whoami"]({ text: "x" });

      const clientA = Option.getOrThrow(
        yield* channel.worker(machineId("alpha")),
      );

      const clientB = Option.getOrThrow(
        yield* channel.worker(machineId("beta")),
      );

      const describedA = yield* clientA["worker.describe"]();
      const describedB = yield* clientB["worker.describe"]();

      yield* a.drop;

      return {
        whoA,
        whoB,
        describedA: String(describedA.machine),
        describedB: String(describedB.machine),
        afterDrop: (yield* until(
          channel.connected,
          (all) => all.length === 1,
        )).map(String),
        stillB: String((yield* clientB["worker.describe"]()).machine),
      };
    }),
  );

  expect(result.whoA).toBe("alpha:x");
  expect(result.whoB).toBe("beta:x");
  expect(result.describedA).toBe("alpha");
  expect(result.describedB).toBe("beta");
  expect(result.afterDrop).toEqual(["beta"]);
  expect(result.stillB).toBe("beta");
});

test("the route refuses a missing token, a token of another scope and a request that isn't an upgrade", async () => {
  const result = await run((ctx) =>
    Effect.gen(function* () {
      const infra = yield* Infra;
      const secret = yield* issue("box");

      const dashboard = Redacted.value(
        (yield* infra.issueToken({ name: "dash", scope: "dashboard" })).secret,
      );

      const status = (token: string | undefined) =>
        Effect.promise(() =>
          fetch(new URL(channelPath, ctx.base), {
            headers: token === undefined ? {} : { [authHeader]: bearer(token) },
          }).then((response) => response.status),
        );

      const refused = yield* Effect.exit(dial(ctx, "upk_nothing", "box"));

      return {
        none: yield* status(undefined),
        dashboard: yield* status(dashboard),
        notUpgrade: yield* status(secret),
        dialRefused: Exit.isFailure(refused),
      };
    }),
  );

  expect(result).toEqual({
    none: 401,
    dashboard: 401,
    notUpgrade: 400,
    dialRefused: true,
  });
});
