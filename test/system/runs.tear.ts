/**
 * Wave 2's milestone: runs end to end over the real server and two real
 * workers talking over real WebSockets. Tear 0.4.0 carries a WebSocket's URL
 * and subprotocols between its hosts but not its headers, and a worker's
 * token rides in the upgrade's `authorization` header, so this suite is one
 * local host rather than the harness's process hosts: the server's
 * production services on `BunHttpServer` at a spare port, over a store and
 * wiki in a temporary folder, and each worker a Bun process of its own
 * (`runs-worker.ts`), so one can be killed outright.
 *
 * The server's clock is one the suite moves forward, so a ten-minute lease
 * lapses and a minute's schedule comes due without waiting. It starts 13
 * minutes behind the workers' real clocks, more than a lease and the
 * schedule's move together, so to a worker every lease is already short and
 * it renews at W1's floor of 5 seconds: a heartbeat shows up quickly.
 *
 * Each trial runs every scenario once, in an order the seed picks, with the
 * kill last as it leaves one worker:
 *
 * - `byHand`: a by-hand run of `tick` is queued, leased, running, finished
 *   and logged.
 * - `schedule`: the clock passes a minute and `tick`'s schedule fires and
 *   runs, while disabled `off`'s doesn't.
 * - `disabled`: `off` is refused by hand, by Try it and by its Upkeep event.
 * - `concurrent`: six `burst` runs at once across both workers, each run once.
 * - `protocol`: a client saying hello on another protocol is refused with
 *   `ProtocolMismatch` and isn't connected.
 * - `kill`: `hang` runs, heartbeats, its worker is SIGKILLed, the lease
 *   lapses, and the other worker runs it again once and finishes it.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { BunHttpServer, BunServices, BunSocket } from "@effect/platform-bun";
import { AutomationId, MachineId, RunId } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import { Fired, type Queued, type RunChange } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { seedWorker } from "@upkeep/server/tokens/testing";
import * as Link from "@upkeep/worker/runtime/Link";
import { layerClient, ServerClient } from "@upkeep/worker/runtime/Server";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Predicate,
  Redacted,
  Result,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { HttpServer } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { fileURLToPath } from "node:url";

const scenarios = [
  "byHand",
  "schedule",
  "disabled",
  "concurrent",
  "protocol",
  "kill",
] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const machineId = Schema.decodeSync(MachineId);

const automationId = Schema.decodeSync(AutomationId);

const workers = [machineId("worker-a"), machineId("worker-b")] as const;

/** A third token, for the client that says hello on another protocol. */
const stranger = machineId("worker-c");

const secretOf = (machine: MachineId) => `upk_${machine}-secret`;

const minute = 60_000;

interface Definition {
  readonly enabled: boolean;
  readonly triggers: ReadonlyArray<string>;
}

/** Every automation the suite's wiki holds; each runs the stand-in `noop`. */
const definitions = {
  tick: {
    enabled: true,
    triggers: ['  - schedule: { cron: "* * * * *" }', "  - by-hand: {}"],
  },
  burst: { enabled: true, triggers: ["  - by-hand: {}"] },
  hang: { enabled: true, triggers: ["  - by-hand: {}"] },
  off: {
    enabled: false,
    triggers: [
      '  - schedule: { cron: "* * * * *" }',
      "  - upkeep: { event: test.ping }",
      "  - by-hand: {}",
    ],
  },
} satisfies Record<string, Definition>;

const definitionText = (id: string, definition: Definition) =>
  [
    "---",
    `id: ${id}`,
    `title: ${id}`,
    "description: An automation of the runs system suite",
    "coordinator: upkeep",
    `enabled: ${definition.enabled}`,
    "when: any-time",
    "coalesce: none",
    "triggers:",
    ...definition.triggers,
    "steps:",
    "  - noop: {}",
    "---",
    "",
    "For the runs system suite.",
    "",
  ].join("\n");

/**
 * A clock at real time plus an offset the suite moves. A sleep ends when the
 * moved time reaches its end, so a move wakes every sleep it carries past.
 */
const movableClock = (start: number) => {
  let offset = start;
  const armed = new Set<() => void>();
  const now = () => Date.now() + offset;
  const nanos = () => BigInt(now()) * 1_000_000n;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
    monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const end = now() + Duration.toMillis(duration);
        let timer: ReturnType<typeof setTimeout> | undefined;

        const arm = () => {
          clearTimeout(timer);

          const left = end - now();

          if (left <= 0) {
            armed.delete(arm);
            resume(Effect.void);

            return;
          }

          timer = setTimeout(arm, Math.min(left, 2 ** 31 - 1));
        };

        armed.add(arm);
        arm();

        return Effect.sync(() => {
          clearTimeout(timer);
          armed.delete(arm);
        });
      }),
  };

  return {
    clock,
    now,
    advance: (millis: number) => {
      offset += millis;

      for (const each of armed) each();
    },
  };
};

/** The server as the binary assembles it, over a store and wiki in `folder`, on `clock`. */
const serverLayer = (folder: string, clock: Clock.Clock) =>
  Host.layer.pipe(
    Layer.provide(DashboardFiles.fromBundle({})),
    Layer.provideMerge(Services.layer),
    Layer.provide(GitHubConfig.layerTest()),
    Layer.provide(Secrets.layerRandom),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(
      Config.layerTest({
        stateDir: `${folder}/state`,
        wikiDir: `${folder}/wiki`,
      }),
    ),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provide(BunServices.layer),
    Layer.provide(Layer.succeed(Clock.Clock, clock)),
  );

type ServerLayer = ReturnType<typeof serverLayer>;

/** One attempt at a run, as `runs-worker.ts` records it. */
const Attempt = Schema.Struct({
  run: Schema.String,
  automation: Schema.String,
  attempt: Schema.Int,
  machine: Schema.String,
});

interface Attempt extends Schema.Schema.Type<typeof Attempt> {}

const decodeAttempt = Schema.decodeUnknownSync(Schema.fromJsonString(Attempt));

interface Worker {
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly ran: string;
}

type Reply =
  | {
      readonly op: "byHand";
      readonly decision: string;
      readonly result: string | undefined;
      readonly states: ReadonlyArray<string>;
      readonly logged: boolean;
    }
  | {
      readonly op: "schedule";
      readonly fired: string;
      readonly result: string | undefined;
    }
  | { readonly op: "disabled"; readonly decisions: ReadonlyArray<string> }
  | {
      readonly op: "concurrent";
      readonly queued: number;
      readonly ended: number;
      readonly ranOnce: boolean;
    }
  | {
      readonly op: "protocol";
      readonly refusal: string;
      readonly connected: boolean;
      readonly othersConnected: boolean;
    }
  | {
      readonly op: "kill";
      readonly exit: string;
      readonly heartbeat: boolean;
      readonly dropped: boolean;
      readonly result: string | undefined;
      readonly attempts: ReadonlyArray<string>;
    };

interface App {
  readonly folder: string;
  readonly base: string;
  readonly clock: ReturnType<typeof movableClock>;
  readonly server: ManagedRuntime.ManagedRuntime<
    Layer.Success<ServerLayer>,
    Layer.Error<ServerLayer>
  >;
  /** Where the workers' processes live; closing it stops them. */
  readonly processes: Scope.Closeable;
  readonly workers: Map<MachineId, Worker>;
  readonly changes: Array<RunChange>;
  /** The latest scenario's reply, which `check` judges. */
  last: Reply | undefined;
}

interface Snap {
  readonly last: Reply | undefined;
  /** How many times each run ended. */
  readonly ended: Record<string, number>;
  /** Changes to runs of the disabled automation, which should never exist. */
  readonly off: number;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly burstMachines: ReadonlyArray<string>;
}

const io = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

/** Runs `effect` against the server, on the server's clock. */
const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Layer.Success<ServerLayer>>,
) =>
  app.server.runPromise(
    effect.pipe(Effect.provideService(Clock.Clock, app.clock.clock)),
  );

const pause = (millis: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, millis));

/** Polls `look` until it gives something, or fails after `within` milliseconds. */
const waitFor = async <A>(
  what: string,
  look: () => A | undefined | Promise<A | undefined>,
  within = 20_000,
) => {
  const end = Date.now() + within;

  for (;;) {
    const found = await look();

    if (found !== undefined) return found;

    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);

    await pause(50);
  }
};

const changed = (app: App) =>
  app.changes.flatMap((change) =>
    Predicate.isTagged(change, "Changed") ? [change.run] : [],
  );

const endOf = (app: App, run: RunId) =>
  app.changes.find(
    (change) => Predicate.isTagged(change, "Ended") && change.run === run,
  );

const resultOf = (change: RunChange | undefined) =>
  change !== undefined && Predicate.isTagged(change, "Ended")
    ? change.result
    : undefined;

const decisionOf = (queued: Queued) =>
  Predicate.isTagged(queued.decision, "Refused")
    ? `Refused ${queued.decision.reason}`
    : queued.decision._tag;

const attemptsOf = async (app: App) => {
  const all: Array<Attempt> = [];

  for (const { ran } of app.workers.values()) {
    const text = await io(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFileString(ran).pipe(Effect.orElseSucceed(() => "")),
      ),
    );

    for (const line of text.split("\n"))
      if (line !== "") all.push(decodeAttempt(line));
  }

  return all;
};

const connectedMachines = (app: App) =>
  on(
    app,
    Effect.map(
      Effect.flatMap(Machines, (machines) => machines.list()),
      (all) => all.filter((each) => each.connected).map((each) => each.id),
    ),
  );

const getRun = (app: App, run: RunId) =>
  on(
    app,
    Effect.flatMap(Runs, (runs) => runs.get({ run })),
  );

const startWorker = async (app: App, machine: MachineId) => {
  const dir = `${app.folder}/${machine}`;
  const config = `${dir}/worker.json`;
  const ran = `${dir}/ran.jsonl`;
  const script = fileURLToPath(new URL("./runs-worker.ts", import.meta.url));

  const handle = await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* fs.makeDirectory(dir, { recursive: true });

      yield* fs.writeFileString(
        config,
        JSON.stringify({
          tools: [],
          checkouts: { mirrors: `${dir}/git`, worktrees: `${dir}/worktrees` },
        }),
      );

      return yield* spawner
        .spawn(
          ChildProcess.make(
            process.execPath,
            ["run", script, app.base, machine, secretOf(machine), config, ran],
            { stdout: "ignore", stderr: "ignore" },
          ),
        )
        .pipe(Scope.provide(app.processes));
    }),
  );

  app.workers.set(machine, { handle, ran });
};

const open = async (): Promise<App> => {
  const folder = await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.makeTempDirectory({ prefix: "upkeep-runs-" });

      yield* fs.makeDirectory(`${made}/state`, { recursive: true });
      yield* fs.makeDirectory(`${made}/wiki/automations`, { recursive: true });

      for (const [id, definition] of Object.entries(definitions))
        yield* fs.writeFileString(
          `${made}/wiki/automations/${id}.md`,
          definitionText(id, definition),
        );

      return made;
    }),
  );

  const clock = movableClock(-13 * minute);
  const server = ManagedRuntime.make(serverLayer(folder, clock.clock));

  const base = await server.runPromise(
    HttpServer.addressFormattedWith(Effect.succeed),
  );

  const app: App = {
    folder,
    base,
    clock,
    server,
    processes: Effect.runSync(Scope.make()),
    workers: new Map(),
    changes: [],
    last: undefined,
  };

  server.runFork(
    Effect.flatMap(Runs, (runs) =>
      Stream.runForEach(runs.changes(), (change) =>
        Effect.sync(() => app.changes.push(change)),
      ),
    ).pipe(Effect.provideService(Clock.Clock, clock.clock)),
  );

  await on(
    app,
    Effect.forEach([...workers, stranger], (machine) =>
      seedWorker({ machine, secret: secretOf(machine) }),
    ),
  );

  // The scheduler's first pass notes each schedule as seen; one moved past
  // before then would never come due
  await waitFor("the scheduler's first pass", async () => {
    const [row] = await on(
      app,
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM run_schedule`,
      ).pipe(Effect.orDie),
    );

    return (row?.n ?? 0) >= 2 ? true : undefined;
  });

  for (const machine of workers) await startWorker(app, machine);

  await waitFor("both workers to connect", async () => {
    const connected = await connectedMachines(app);

    return workers.every((machine) => connected.includes(machine))
      ? true
      : undefined;
  });

  return app;
};

const queueByHand = (app: App, automation: string) =>
  on(
    app,
    Effect.flatMap(Runs, (runs) =>
      runs.queue({
        automation: automationId(automation),
        fired: Fired.cases.ByHand.make({ by: "cli" }),
      }),
    ),
  );

const runOf = (queued: Queued) => queued.run?.id ?? RunId.make("none");

const byHand = async (app: App): Promise<Reply> => {
  const queued = await queueByHand(app, "tick");
  const run = runOf(queued);
  const ended = await waitFor("the by-hand run to end", () => endOf(app, run));

  const page = await on(
    app,
    Effect.flatMap(Log, (log) => log.read({ run, limit: 20 })),
  );

  return {
    op: "byHand",
    decision: decisionOf(queued),
    result: resultOf(ended),
    states: changed(app)
      .filter((each) => each.id === run)
      .map((each) => each.state),
    logged: page.entries.some((entry) => entry.kind === "run"),
  };
};

const schedule = async (app: App): Promise<Reply> => {
  const before = new Set(changed(app).map((each) => each.id));

  // Past the next minute's start, and a whole minute on, so the scheduler's
  // own sleep since its last pass is over too
  app.clock.advance(2 * minute - (app.clock.now() % minute) + 1_000);

  const fired = await waitFor("tick's schedule to fire", () =>
    changed(app).find(
      (each) =>
        each.automation === "tick" &&
        Predicate.isTagged(each.fired, "Schedule") &&
        !before.has(each.id),
    ),
  );

  const ended = await waitFor("the scheduled run to end", () =>
    endOf(app, fired.id),
  );

  return { op: "schedule", fired: fired.fired._tag, result: resultOf(ended) };
};

const disabled = async (app: App): Promise<Reply> => {
  const automation = automationId("off");

  const decisions = await on(
    app,
    Effect.gen(function* () {
      const runs = yield* Runs;

      const hand = yield* runs.queue({
        automation,
        fired: Fired.cases.ByHand.make({ by: "dashboard" }),
      });

      const tryIt = yield* runs.queue({
        automation,
        fired: Fired.cases.TryIt.make({}),
      });

      const event = yield* runs.emit({ event: "test.ping" });

      return [hand, tryIt, ...event].map(decisionOf);
    }),
  );

  return { op: "disabled", decisions };
};

const concurrent = async (app: App): Promise<Reply> => {
  const queued = await Promise.all(
    Array.from({ length: 6 }, () => queueByHand(app, "burst")),
  );

  const ids = queued.map(runOf);

  await waitFor(
    "every burst run to end",
    () => (ids.every((id) => endOf(app, id) !== undefined) ? true : undefined),
    30_000,
  );

  const attempts = (await attemptsOf(app)).filter((each) =>
    ids.some((id) => id === each.run),
  );

  return {
    op: "concurrent",
    queued: new Set(ids).size,
    ended: ids.filter((id) => endOf(app, id) !== undefined).length,
    ranOnce:
      attempts.length === ids.length &&
      new Set(attempts.map((each) => each.run)).size === ids.length,
  };
};

const mismatch = async (app: App): Promise<Reply> => {
  const bare = layerClient.pipe(
    Layer.provide(
      Link.layerProtocol.pipe(
        Layer.provideMerge(
          Link.layer({
            server: app.base,
            token: Redacted.make(secretOf(stranger)),
          }),
        ),
      ),
    ),
    Layer.provide(BunSocket.layerWebSocketConstructor),
  );

  const answer = await Effect.runPromise(
    Effect.flatMap(ServerClient, (client) =>
      client["machines.hello"]({
        machine: stranger,
        protocol: protocol - 1,
        version: "0.0.0-test",
        capabilities: {
          os: "linux",
          arch: "x64",
          runners: [],
          tools: [],
          steps: [],
        },
      }),
    ).pipe(
      // The link carries calls a moment after it opens, as the worker's own hello finds
      Effect.retry({
        while: (error) => Predicate.isTagged(error, "RpcClientError"),
        schedule: Schedule.spaced("200 millis"),
        times: 25,
      }),
      Effect.timeout("10 seconds"),
      Effect.result,
      Effect.provide(bare),
      Effect.scoped,
    ),
  );

  const connected = await connectedMachines(app);

  const refusal = Result.isSuccess(answer)
    ? "Welcome"
    : Predicate.isTagged(answer.failure, "ProtocolMismatch")
      ? `ProtocolMismatch ${answer.failure.server}/${answer.failure.worker}`
      : answer.failure._tag;

  return {
    op: "protocol",
    refusal,
    connected: connected.includes(stranger),
    othersConnected: workers.every((machine) => connected.includes(machine)),
  };
};

const kill = async (app: App): Promise<Reply> => {
  const run = runOf(await queueByHand(app, "hang"));

  const running = await waitFor("hang to be running", async () => {
    const found = await getRun(app, run);

    return found.state === "running" ? found.lease : undefined;
  });

  const heartbeat = await waitFor("hang's heartbeat", async () => {
    const found = await getRun(app, run);

    return (found.lease?.until ?? "") > running.until ? true : undefined;
  });

  const worker = app.workers.get(running.machine);

  const exit = await io(
    Effect.gen(function* () {
      if (worker === undefined) return "no worker";

      yield* worker.handle.kill({ killSignal: "SIGKILL" });

      // A killed process's exit fails, with the signal in its cause
      const code = yield* Effect.result(worker.handle.exitCode);

      if (Result.isSuccess(code)) return `exit ${code.success}`;

      const why = String(code.failure.cause);

      return why.includes("'SIGKILL'") ? "SIGKILL" : why;
    }),
  );

  const dropped = await waitFor(
    "the server to see the worker gone",
    async () =>
      (await connectedMachines(app)).includes(running.machine)
        ? undefined
        : true,
  );

  app.clock.advance(11 * minute);

  const ended = await waitFor("hang to end on the other worker", () =>
    endOf(app, run),
  );

  const attempts = (await attemptsOf(app))
    .filter((each) => each.run === run)
    .toSorted((a, b) => a.attempt - b.attempt)
    .map(
      (each) =>
        `${each.attempt}@${each.machine === running.machine ? "killed" : "other"}`,
    );

  return {
    op: "kill",
    exit,
    heartbeat,
    dropped,
    result: resultOf(ended),
    attempts,
  };
};

const scenario: Record<Scenario, (app: App) => Promise<Reply>> = {
  byHand,
  schedule,
  disabled,
  concurrent,
  protocol: mismatch,
  kill,
};

const close = async (app: App) => {
  await Effect.runPromise(Scope.close(app.processes, Exit.void));
  await app.server.dispose();

  await io(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.remove(app.folder, { recursive: true }),
    ),
  );
};

const observe = async (app: App): Promise<Snap> => {
  const ended: Record<string, number> = {};

  for (const change of app.changes)
    if (Predicate.isTagged(change, "Ended"))
      ended[change.run] = (ended[change.run] ?? 0) + 1;

  const attempts = await attemptsOf(app);

  return {
    last: app.last,
    ended,
    off: app.changes.filter((change) =>
      Predicate.isTagged(change, "Ended")
        ? change.automation === "off"
        : change.run.automation === "off",
    ).length,
    attempts,
    burstMachines: [
      ...new Set(
        attempts
          .filter((each) => each.automation === "burst")
          .map((each) => each.machine),
      ),
    ].toSorted(),
  };
};

const system = host<App, Act, Reply, Snap>({
  open,
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe,
  close,
});

/** The latest scenario's reply, judged once, at the check after it. */
const judge = (reply: Reply) => {
  switch (reply.op) {
    case "byHand":
      expect(reply.decision, "by-hand-queued").toEqual("Queued");
      expect(reply.result, "by-hand-finished").toEqual("nothing");

      assert(
        reply.states.includes("leased") && reply.states.includes("running"),
        "by-hand-leased-then-running",
        reply.states.join(", "),
      );

      assert(reply.logged, "by-hand-logged", "no run entry in the log");

      return;
    case "schedule":
      expect(reply.fired, "schedule-fired").toEqual("Schedule");
      expect(reply.result, "schedule-finished").toEqual("nothing");

      return;
    case "disabled":
      expect(reply.decisions, "disabled-refused-every-way").toEqual([
        "Refused off",
        "Refused off",
        "Refused off",
      ]);

      return;
    case "concurrent":
      expect(reply.queued, "concurrent-queued").toEqual(6);
      expect(reply.ended, "concurrent-ended").toEqual(6);

      assert(
        reply.ranOnce,
        "concurrent-ran-once",
        "a burst run ran twice or not at all",
      );

      return;
    case "protocol":
      expect(reply.refusal, "protocol-refused").toEqual(
        `ProtocolMismatch ${protocol}/${protocol - 1}`,
      );

      assert(
        !reply.connected,
        "protocol-not-connected",
        "the refused client is connected",
      );

      assert(
        reply.othersConnected,
        "protocol-others-connected",
        "a worker dropped",
      );

      return;
    case "kill":
      expect(reply.exit, "kill-sigkill").toEqual("SIGKILL");
      assert(reply.heartbeat, "kill-heartbeat", "no heartbeat");
      assert(reply.dropped, "kill-dropped", "still connected");
      expect(reply.result, "kill-finished-elsewhere").toEqual("nothing");

      expect(reply.attempts, "kill-requeued-once").toEqual([
        "1@killed",
        "2@other",
      ]);
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "runs",
  maxSteps: scenarios.length,
  hosts: { system },
  cover: { "both-workers-claimed": 0 },
  state: () => ({ done: [] }),
  choices(w) {
    const left = scenarios.filter((each) => !w.state.done.includes(each));
    const first = left.filter((each) => each !== "kill");

    return (first.length > 0 ? first : left).map((op) => choice<Act>({ op }));
  },
  act(w, a) {
    w.state.done.push(a.op);
    w.hosts.system.send(a);
  },
  check(w) {
    const snap = w.snapshots.system;

    if (snap.last !== undefined) judge(snap.last);

    for (const [run, times] of Object.entries(snap.ended))
      assert(times === 1, "a-run-ends-once", `${run} ended ${times} times`);

    expect(snap.off, "disabled-never-runs").toEqual(0);

    const seen = new Set<string>();

    for (const each of snap.attempts) {
      const key = `${each.run}#${each.attempt}`;

      assert(!seen.has(key), "an-attempt-runs-once", `${key} ran twice`);
      seen.add(key);
    }

    if (snap.burstMachines.length === 2) w.collect("both-workers-claimed");
  },
});
