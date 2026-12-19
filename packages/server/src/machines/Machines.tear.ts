/**
 * A Tear model of Machines and Channel over their real layers, `:memory:`
 * and in-memory sockets: seeded, overlapping connects for three machines,
 * hellos (on the right and the wrong protocol), drops (a worker closing its
 * socket), replacements (a second connection for a machine that's already
 * connected, which closes the first), `forget` calls and `place` calls. Each call runs under
 * a `Random` seeded by the trial and the call's turn, on a test clock set
 * before the services build, so a replay makes the same ids.
 *
 * It checks that a machine is connected exactly while it has one live link
 * that said hello on this protocol, as `Channel.connected` and
 * `Machines.list` both say; that no machine has two such links; that `place`
 * never answers a machine that wasn't connected while it ran, or one whose
 * capabilities don't fit the request; that a hello on another protocol is
 * refused as `ProtocolMismatch`; that a forgotten machine is never reported
 * connected while `list` and `get` don't have it, even when its forget
 * overlaps a hello; and that `changes` alternates connected and
 * disconnected per machine and ends on what the store holds.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { protocol } from "@upkeep/api/protocol";
import type { Hello, PlaceRequest } from "@upkeep/api/machines/Schema";
import { Service as Machines } from "@upkeep/api/machines/Service";
import {
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Random,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { Channel } from "./Channel.ts";
import {
  layer,
  machineId,
  memoryPair,
  sayHello,
  serverHooks,
  standIn,
  type StandIn,
  TestRpcs,
} from "./testing.ts";

const names = ["a", "b", "c"] as const;

type Name = (typeof names)[number];

interface Caps {
  readonly runners: Hello["capabilities"]["runners"];
  readonly tools: ReadonlyArray<string>;
}

/** What each machine says it can do, so a request can be checked against it. */
const capabilitiesOf = {
  a: { runners: ["headless", "herdr"], tools: ["gh"] },
  b: { runners: ["headless"], tools: ["gh", "hc"] },
  c: { runners: ["headless", "herdr"], tools: [] },
} satisfies Record<Name, Caps>;

const capsOf = (machine: string): Caps => {
  const name = names.find((candidate) => candidate === machine);

  if (name === undefined) throw new Error(`No machine ${machine}`);

  return capabilitiesOf[name];
};

const requests: ReadonlyArray<PlaceRequest> = [
  { kind: "run" },
  { kind: "session" },
  { kind: "run", runner: "herdr" },
  { kind: "run", tools: ["hc"] },
  { kind: "run", machine: machineId("b") },
  { kind: "session", runner: "herdr", tools: ["gh"] },
];

type Act =
  | { op: "connect"; m: Name }
  | { op: "hello"; m: Name; good: boolean }
  | { op: "drop"; m: Name }
  | { op: "forget"; m: Name }
  | { op: "place"; pick: number };

const Reply = Schema.Union([
  Schema.Struct({ op: Schema.Literal("connect"), m: Schema.String }),
  Schema.Struct({
    op: Schema.Literal("hello"),
    m: Schema.String,
    good: Schema.Boolean,
    skipped: Schema.Boolean,
    outcome: Schema.String,
  }),
  Schema.Struct({ op: Schema.Literal("drop"), m: Schema.String }),
  Schema.Struct({
    op: Schema.Literal("forget"),
    m: Schema.String,
    outcome: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("place"),
    pick: Schema.Number,
    chosen: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    before: Schema.Array(Schema.String),
    seen: Schema.Number,
  }),
]);

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface MachineView {
  readonly m: string;
  readonly serverConnected: boolean;
  readonly listConnected: boolean;
  readonly listed: boolean;
  readonly gettable: boolean;
  readonly getConnected: boolean;
  readonly expected: boolean;
  readonly helloedOpen: number;
}

interface Snap {
  readonly machines: ReadonlyArray<MachineView>;
  readonly open: ReadonlyArray<string>;
  readonly changes: ReadonlyArray<string>;
}

interface PlaceFact {
  readonly pick: number;
  readonly chosen: string | null;
  readonly before: ReadonlyArray<string>;
  readonly seen: number;
}

interface State {
  places: Array<PlaceFact>;
  badHellos: Array<string>;
  goodHellos: Array<string>;
  forgets: Array<string>;
}

interface Conn {
  readonly m: Name;
  readonly scope: Scope.Closeable;
  readonly worker: StandIn;
  helloOk: boolean;
}

const start = Date.parse("2026-03-10T12:00:00Z");

const makeRuntime = () =>
  ManagedRuntime.make(
    Layer.unwrap(Effect.map(serverHooks, layer)).pipe(
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly seed: string;
  readonly calls: { n: number };
  readonly conns: Array<Conn>;
  readonly changes: Array<string>;
  inflight: number;
}

/** Runs one call under a `Random` seeded by the trial and the call's turn, so a replay makes the same ids. */
const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof layer>>>,
) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const live = (conn: Conn) => conn.worker.link.isOpen();

const settle = async (app: App) => {
  let stable = 0;
  let last = "";

  while (stable < 30) {
    await app.runtime.runPromise(Effect.yieldNow);

    const signature = JSON.stringify([
      app.inflight,
      app.changes.length,
      app.conns.map(live),
    ]);

    if (signature === last && app.inflight === 0) stable += 1;
    else {
      stable = 0;
      last = signature;
    }
  }
};

const machinesHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const app: App = {
      runtime: makeRuntime(),
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      conns: [],
      changes: [],
      inflight: 0,
    };

    app.runtime.runFork(
      Effect.flatMap(Channel, (channel) =>
        channel.changes.pipe(
          Stream.runForEach((change) =>
            Effect.sync(() => {
              app.changes.push(
                `${change.machine}:${change.connected ? "up" : "down"}`,
              );
            }),
          ),
        ),
      ),
    );

    // The subscription is live before the first action
    await settle(app);

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    app.inflight += 1;

    try {
      switch (a.op) {
        case "connect": {
          const exit = await on(
            app,
            Effect.gen(function* () {
              const scope = yield* Scope.make();
              const channel = yield* Channel;
              const pair = yield* memoryPair;

              yield* channel
                .connect(TestRpcs, pair.server, {
                  token: `tok_${a.m}`,
                  scope: "worker",
                  machine: machineId(a.m),
                })
                .pipe(Scope.provide(scope), Effect.forkIn(scope));

              const worker = yield* standIn(pair.worker, machineId(a.m)).pipe(
                Scope.provide(scope),
              );

              return { scope, worker };
            }),
          );

          if (!Exit.isSuccess(exit)) throw new Error("connect failed");

          app.conns.push({
            m: a.m,
            scope: exit.value.scope,
            worker: exit.value.worker,
            helloOk: false,
          });

          return { op: "connect", m: a.m };
        }

        case "hello": {
          const conn = app.conns.findLast((c) => c.m === a.m && live(c));

          if (conn === undefined)
            return {
              op: "hello",
              m: a.m,
              good: a.good,
              skipped: true,
              outcome: "skipped",
            };

          const exit = await on(
            app,
            sayHello(conn.worker, {
              protocol: a.good ? protocol : protocol - 1,
              capabilities: {
                os: "linux",
                arch: "x64",
                runners: capsOf(a.m).runners,
                tools: capsOf(a.m).tools,
                steps: [],
              },
            }).pipe(
              Effect.match({
                onSuccess: () => "ok",
                onFailure: (error) => error._tag,
              }),
            ),
          );

          if (!Exit.isSuccess(exit)) throw new Error("hello died");

          if (exit.value === "ok") conn.helloOk = true;

          return {
            op: "hello",
            m: a.m,
            good: a.good,
            skipped: false,
            outcome: exit.value,
          };
        }

        case "drop": {
          const conn = app.conns.findLast((c) => c.m === a.m && live(c));

          if (conn !== undefined) {
            const exit = await on(app, conn.worker.drop);

            if (!Exit.isSuccess(exit)) throw new Error("drop failed");
          }

          return { op: "drop", m: a.m };
        }

        case "forget": {
          const exit = await on(
            app,
            Effect.gen(function* () {
              // A forget lands at a random point of a hello that started with it
              const ticks = yield* Random.nextIntBetween(0, 60);

              yield* Effect.forEach(
                Array.from({ length: ticks }),
                () => Effect.yieldNow,
              );

              const machines = yield* Machines;

              return yield* machines.forget({ machine: machineId(a.m) });
            }).pipe(
              Effect.match({
                onSuccess: () => "ok",
                onFailure: (error) => error._tag,
              }),
            ),
          );

          if (!Exit.isSuccess(exit)) throw new Error("forget died");

          return { op: "forget", m: a.m, outcome: exit.value };
        }

        case "place": {
          const request = requests[a.pick];

          if (request === undefined) throw new Error(`No request ${a.pick}`);

          const seen = app.changes.length;

          const exit = await on(
            app,
            Effect.gen(function* () {
              const channel = yield* Channel;
              const machines = yield* Machines;
              const before = yield* channel.connected;

              const answer = yield* machines.place(request).pipe(
                Effect.match({
                  onSuccess: (machine) => ({
                    chosen: String(machine),
                    error: null,
                  }),
                  onFailure: (error) => ({ chosen: null, error: error._tag }),
                }),
              );

              return { before, answer };
            }),
          );

          if (!Exit.isSuccess(exit)) throw new Error("place died");

          const { before, answer } = exit.value;

          return {
            op: "place",
            pick: a.pick,
            chosen: answer.chosen,
            error: answer.error,
            before: before.map(String),
            seen,
          };
        }
      }
    } finally {
      app.inflight -= 1;
    }
  },
  observe: async (app): Promise<Snap> => {
    await settle(app);

    const read = await on(
      app,
      Effect.gen(function* () {
        const channel = yield* Channel;
        const machines = yield* Machines;

        return {
          connected: (yield* channel.connected).map(String),
          listed: yield* machines.list(),
          got: yield* Effect.forEach(names, (m) =>
            machines.get({ machine: machineId(m) }).pipe(
              Effect.map((machine) => ({ m, connected: machine.connected })),
              Effect.catchTag("MachineNotFound", () => Effect.succeed({ m })),
            ),
          ),
        };
      }),
    );

    if (!Exit.isSuccess(read)) throw new Error("observe failed");

    const { connected, listed, got } = read.value;

    return {
      machines: names.map((m) => {
        const mine = app.conns.filter((c) => c.m === m);

        const helloedOpen = mine.filter((c) => c.helloOk && live(c)).length;

        const fetched = got.find((g) => g.m === m);

        return {
          m,
          serverConnected: connected.includes(m),
          listConnected: listed.some((l) => l.id === m && l.connected),
          listed: listed.some((l) => l.id === m),
          gettable: fetched !== undefined && "connected" in fetched,
          getConnected:
            fetched !== undefined &&
            "connected" in fetched &&
            fetched.connected,
          expected: helloedOpen > 0,
          helloedOpen,
        };
      }),
      open: app.conns.filter(live).map((c) => c.m),
      changes: [...app.changes],
    };
  },
  close: async (app) => {
    for (const conn of app.conns)
      await Effect.runPromise(Scope.close(conn.scope, Exit.void));

    await app.runtime.dispose();
  },
});

const machineChoices = (): Array<Choice<Act>> =>
  names.flatMap((m): Array<Choice<Act>> => [
    choice<Act>({ op: "connect", m }, 2),
    choice<Act>({ op: "hello", m, good: true }, 3),
    choice<Act>({ op: "hello", m, good: false }),
    choice<Act>({ op: "drop", m }),
    choice<Act>({ op: "forget", m }),
  ]);

export default test<Act, State, { machines: typeof machinesHost }>({
  id: "machines-channel",
  maxSteps: 16,
  concurrency: 3,
  hosts: { machines: machinesHost },
  state: () => ({ places: [], badHellos: [], goodHellos: [], forgets: [] }),
  choices() {
    return [
      ...machineChoices(),
      ...requests.map((_, pick) => choice<Act>({ op: "place", pick })),
    ];
  },
  act(w, a) {
    w.hosts.machines.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw: Reply = decodeReply(rawReply);

    if (raw.op === "place") {
      w.state.places.push({
        pick: raw.pick,
        chosen: raw.chosen,
        before: raw.before,
        seen: raw.seen,
      });

      return;
    }

    if (raw.op === "forget") {
      w.state.forgets.push(raw.outcome);

      return;
    }

    if (raw.op !== "hello" || raw.skipped) return;

    if (raw.good) w.state.goodHellos.push(raw.outcome);
    else w.state.badHellos.push(raw.outcome);
  },
  check(w) {
    const { machines, changes } = w.snapshots.machines;

    for (const outcome of w.state.badHellos)
      assert(
        outcome === "ProtocolMismatch" || outcome === "RpcClientError",
        "a-wrong-protocol-is-refused",
        outcome,
      );

    for (const outcome of w.state.goodHellos)
      assert(
        outcome === "ok" || outcome === "RpcClientError",
        "a-right-hello-only-fails-with-its-link",
        outcome,
      );

    for (const outcome of w.state.forgets)
      assert(
        outcome === "ok" || outcome === "MachineNotFound",
        "a-forget-is-done-or-not-found",
        outcome,
      );

    for (const view of machines) {
      assert(
        !view.serverConnected || (view.listed && view.gettable),
        "a-forgotten-machine-is-never-connected",
        `${view.m} is connected but list=${view.listed} get=${view.gettable}`,
      );

      expect(
        view.getConnected,
        `${view.m}-get-agrees-with-the-channel`,
      ).toEqual(view.serverConnected);

      expect(view.gettable, `${view.m}-get-agrees-with-list`).toEqual(
        view.listed,
      );
      expect(
        view.serverConnected,
        `${view.m}-is-connected-exactly-while-it-has-a-live-hello`,
      ).toEqual(view.expected);

      expect(
        view.listConnected,
        `${view.m}-list-agrees-with-the-channel`,
      ).toEqual(view.serverConnected);

      assert(
        view.helloedOpen <= 1,
        "one-live-hello-per-machine",
        `${view.m} has ${view.helloedOpen}`,
      );

      const own = changes.filter((c) => c.startsWith(`${view.m}:`));

      own.forEach((event, index) => {
        assert(
          event === `${view.m}:${index % 2 === 0 ? "up" : "down"}`,
          "changes-alternate-per-machine",
          `${view.m}: ${own.join(",")}`,
        );
      });

      expect(
        own.at(-1) === `${view.m}:up`,
        `${view.m}-changes-end-on-what-the-store-holds`,
      ).toEqual(view.serverConnected);
    }

    for (const fact of w.state.places) {
      if (fact.chosen === null) continue;

      const request = requests[fact.pick];

      if (request === undefined) throw new Error(`No request ${fact.pick}`);

      const caps = capsOf(fact.chosen);

      const wasConnected =
        fact.before.includes(fact.chosen) ||
        changes.slice(fact.seen).includes(`${fact.chosen}:up`);

      assert(
        wasConnected,
        "place-never-answers-a-machine-that-wasnt-connected",
        `${fact.chosen} for request ${fact.pick}`,
      );

      assert(
        (request.runner === undefined ||
          caps.runners.includes(request.runner)) &&
          (request.tools ?? []).every((tool) => caps.tools.includes(tool)) &&
          (request.machine === undefined || request.machine === fact.chosen),
        "place-answers-a-machine-that-fits",
        `${fact.chosen} for request ${fact.pick}`,
      );
    }
  },
});
