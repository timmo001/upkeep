/**
 * A Tear model of the worker's runtime: the real `Runtime.layerOn` (hello,
 * lanes, claim loop, executor, run log, handlers) over an in-memory link to a
 * server end made the way the server's channel route is: `openLink`, a
 * stock `RpcServer` and `RpcClient`. The server's Runs and Machines are the
 * stand-in in `simserver.ts`, which can misbehave as the real ones never
 * should (the `boot` system suite covers the real channel); the
 * steps are real `defineStep` steps on test behaviour: ok, quiet, slow (a
 * lane held for twenty seconds), flaky (a transient failure first) and bad
 * (a permanent one). Seeded, overlapping actions: queue a run (some placed on
 * another machine), nudge, change the lanes, a server that leases one run too
 * many, cancel a running run, drop the link mid-run, hang the worker up (a
 * SIGHUP, which drains it), a SIGHUP while a claim has leased runs and not
 * yet answered, an unreachable server,
 * and the clock moving past the lease and the retry delays. The test clock is
 * set before anything that forks a timer, and the link's jitter reads a
 * `Random` seeded by the trial.
 *
 * It checks that a claim asks only for the lanes that are free, and never
 * when the machine doesn't take runs; that a run placed on another machine,
 * or leased beyond the free lanes, is never started (no step runs, no call is
 * made about it); that no run is finished twice (one key per run), and never
 * after the server told the worker, on the same link, that it lost the lease;
 * that `progress` steps only increase within an attempt; and that a run
 * cancelled while its steps were running finishes `cancelled` (or ends
 * silently on a lost lease), and nothing else does, so the drain a hangup
 * starts never cuts a run in hand off; and that a hung-up worker claims
 * nothing more, and never starts a run a claim in flight leased at the SIGHUP.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { WorkerRpcs } from "@upkeep/api/channel";
import { BunServices } from "@effect/platform-bun";
import { makeLinkServer, openLink } from "@upkeep/api/mux";
import { defineStep, StepFailed, type StepCall } from "@upkeep/api/steps";
import type { Finding, StepOutcome } from "@upkeep/api/steps";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Queue,
  Random,
  Redacted,
  Schedule,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { HttpClient } from "effect/http";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { Socket, SocketServer } from "effect/socket";
import { machineId, claimedRun, runId } from "./fixtures.ts";
import * as Link from "./Link.ts";
import { layerOn } from "./Runtime.ts";
import { handlers, newSim, type Sim, SimRpcs } from "./simserver.ts";
import { registerSteps } from "./Steps.ts";
import { clockFrom, newNet, type Net, type Pair } from "./testing.ts";
import { Worker } from "./Worker.ts";

type Kind = "ok" | "quiet" | "slow" | "flaky" | "bad" | "hang";

type WorkerClient = RpcClient.FromGroup<typeof WorkerRpcs, RpcClientError>;

const stepOf = {
  ok: "noop",
  quiet: "notifications",
  slow: "kestrel-health",
  flaky: "model-check",
  bad: "daily-summary",
  hang: "wiki-check",
} as const;

interface Cancel {
  readonly run: string;
  readonly epoch: number;
  /** Whether the run's steps were still going when the cancel arrived. */
  readonly wins: boolean;
  readonly ok: boolean;
}

interface App {
  readonly scope: Scope.Closeable;
  readonly clock: Context.Context<TestClock.TestClock>;
  readonly ctx: Context.Context<TestClock.TestClock | Worker>;
  readonly net: Net;
  readonly sim: Sim;
  readonly executed: Array<{ readonly run: string; readonly id: string }>;
  readonly tries: Map<string, number>;
  readonly ended: Map<string, number>;
  readonly dead: Set<string>;
  readonly cancels: Array<Cancel>;
  /** How many claims the server had seen when the worker was hung up, once it has been. */
  hungUpAt: number | null;
  /** The runs a claim had leased, and not yet answered, when the worker was hung up. */
  readonly handedBack: Array<string>;
  server: { readonly epoch: number; readonly client: WorkerClient } | null;
}

type Act =
  | { op: "queue"; plan: ReadonlyArray<Kind>; elsewhere: boolean }
  | { op: "nudge" }
  | { op: "lanes"; lanes: number; takes: boolean }
  | { op: "sloppy"; on: boolean }
  | { op: "cancel"; run: string }
  | { op: "drop" }
  | { op: "hangup" }
  | { op: "hangupInClaim" }
  | { op: "tick"; ms: number }
  | { op: "reach"; on: boolean };

interface RunView {
  readonly id: string;
  readonly state: string;
  readonly attempt: number;
  readonly refused: boolean;
  readonly steps: number;
  readonly result: string | undefined;
  readonly done: boolean;
}

interface Snap {
  readonly epoch: number;
  readonly up: boolean;
  readonly running: ReadonlyArray<string> | null;
  readonly runs: ReadonlyArray<RunView>;
  readonly claims: Sim["claims"];
  readonly progress: Sim["progress"];
  readonly finishes: Sim["finishes"];
  readonly lostOn: ReadonlyArray<string>;
  readonly touched: ReadonlyArray<string>;
  readonly executed: ReadonlyArray<{
    readonly run: string;
    readonly id: string;
  }>;
  readonly cancels: ReadonlyArray<Cancel>;
  readonly hungUpAt: number | null;
  readonly handedBack: ReadonlyArray<string>;
  readonly peakLanes: number;
}

const start = Date.parse("2026-03-10T12:00:00Z");

const machine = machineId("worker-a");

const finding: Finding = { key: "k", summary: "found" };

const done = (summary: string): StepOutcome => ({
  outcome: "done",
  summary,
  findings: [],
  outputs: [],
  agent: false,
});

const makeSteps = (app: () => App) => {
  const seen = (run: string, id: string) =>
    Effect.sync(() => {
      app().executed.push({ run, id });
    });

  const end = (run: string) =>
    Effect.sync(() => {
      app().ended.set(run, (app().ended.get(run) ?? 0) + 1);
    });

  const check = (id: string, run: string, found: ReadonlyArray<Finding>) =>
    seen(run, id).pipe(Effect.as(found));

  return registerSteps([
    defineStep({
      id: "noop",
      check: (_, context) => check("noop", context.run, [finding]),
      act: (_, __, context) => end(context.run).pipe(Effect.as(done("ok"))),
    }),
    defineStep({
      id: "notifications",
      check: (_, context) =>
        check("notifications", context.run, []).pipe(
          Effect.tap(() => end(context.run)),
        ),
      act: () => Effect.succeed(done("unreachable")),
    }),
    defineStep({
      id: "kestrel-health",
      check: (_, context) => check("kestrel-health", context.run, [finding]),
      act: (_, __, context) =>
        Effect.sleep("20 seconds").pipe(
          Effect.andThen(end(context.run)),
          Effect.as(done("slow")),
        ),
    }),
    defineStep({
      id: "model-check",
      check: (_, context) =>
        Effect.gen(function* () {
          const tries = app().tries.get(context.run) ?? 0;

          app().tries.set(context.run, tries + 1);

          if (tries === 0)
            return yield* new StepFailed({
              step: "model-check",
              message: "rate limited",
              transient: true,
            });

          return yield* check("model-check", context.run, [finding]);
        }),
      act: (_, __, context) => end(context.run).pipe(Effect.as(done("flaky"))),
    }),
    defineStep({
      id: "wiki-check",
      check: (_, context) => check("wiki-check", context.run, [finding]),
      act: () => Effect.never,
    }),
    defineStep({
      id: "daily-summary",
      check: (_, context) =>
        Effect.sync(() => app().dead.add(context.run)).pipe(
          Effect.andThen(
            new StepFailed({
              step: "daily-summary",
              message: "broken",
              transient: false,
            }),
          ),
        ),
      act: () => Effect.succeed(done("unreachable")),
    }),
  ]);
};

/** The server's end of one link, as the channel route makes it. */
const serveLink = (app: () => App, pair: Pair, epoch: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const link = yield* openLink(pair.server, "S");
      const { server, accept } = yield* makeLinkServer;
      let client: WorkerClient | undefined;

      const running = Effect.suspend(() =>
        client === undefined
          ? Effect.succeed(0)
          : client["worker.describe"]().pipe(
              Effect.map((described) => described.runs.length),
              Effect.orElseSucceed(() => 0),
            ),
      );

      yield* Layer.build(
        RpcServer.layer(SimRpcs).pipe(
          Layer.provide(RpcServer.layerProtocolSocketServer),
          Layer.provide(Layer.succeed(SocketServer.SocketServer, server)),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(handlers(app().sim, epoch, running)),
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

      client = yield* RpcClient.make(WorkerRpcs).pipe(Effect.provide(protocol));

      app().server = { epoch, client };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (app().server?.epoch === epoch) app().server = null;
        }),
      );

      yield* link.closed;
    }),
  );

const noNetwork = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("The model has no network")),
);

/**
 * A worker config in a temporary folder removed with the app's scope, whose
 * checkouts live inside it, so the runtime's Checkouts never sweeps a real
 * cache.
 */
const configIn = (scope: Scope.Scope) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const folder = yield* fs.makeTempDirectoryScoped({
      prefix: "upkeep-runtime-",
    });

    const path = `${folder}/worker.json`;

    yield* fs.writeFileString(
      path,
      JSON.stringify({
        // No tools, so the worker never reaches this machine's OpenCode or Inbox.
        tools: [],
        checkouts: {
          mirrors: `${folder}/git`,
          worktrees: `${folder}/worktrees`,
        },
      }),
    );

    return path;
  }).pipe(Scope.provide(scope), Effect.provide(BunServices.layer));

const makeApp = async (seed: string): Promise<App> => {
  const scope = Scope.makeUnsafe();

  const seeded = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(Random.withSeed(effect, seed));

  const clock = await seeded(Layer.buildWithScope(clockFrom(start), scope));
  const net = await Effect.runPromise(newNet);
  const config = await Effect.runPromise(configIn(scope));
  let current: App | undefined;

  const app = () => {
    if (current === undefined) throw new Error("The app isn't open yet");

    return current;
  };

  const worker = layerOn(
    {
      machine,
      token: Redacted.make("test-token"),
      config,
      version: "9.9.9",
    },
    Link.layerDial(net.dial),
    makeSteps(app),
  ).pipe(
    Layer.provide(noNetwork),
    Layer.provideMerge(Layer.succeedContext(clock)),
  );

  const ctx = await seeded(Layer.buildWithScope(worker, scope));

  const created: App = {
    scope,
    clock,
    ctx,
    net,
    sim: newSim({
      lanes: 2,
      takesRuns: true,
      takesSessions: false,
      herdrHome: false,
    }),
    executed: [],
    tries: new Map(),
    ended: new Map(),
    dead: new Set(),
    cancels: [],
    hungUpAt: null,
    handedBack: [],
    server: null,
  };

  current = created;

  const acceptor = Effect.gen(function* () {
    while (true) {
      const { pair, epoch } = yield* Queue.take(net.accepted);

      yield* Effect.forkIn(serveLink(app, pair, epoch), scope);
    }
  });

  Effect.runFork(
    Random.withSeed(
      Effect.provide(Effect.forkIn(acceptor, scope), clock),
      seed,
    ),
  );

  return created;
};

const run = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Worker | TestClock.TestClock>,
) => Effect.runPromiseExit(Effect.provide(effect, app.ctx));

const stepsDone = (app: App, id: string) => {
  const found = app.sim.runs.find((candidate) => candidate.id === id);

  return (
    app.dead.has(id) ||
    found === undefined ||
    (app.ended.get(id) ?? 0) >= found.steps
  );
};

const summary = (app: App) =>
  JSON.stringify([
    app.sim.runs.map((found) => found.state),
    app.sim.finishes.length,
    app.sim.progress.length,
    app.sim.claims.length,
    app.executed.length,
    app.net.pairs.map((pair) => pair.isClosed()),
    app.server?.epoch ?? 0,
    [...app.ended.values()],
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

const enqueue = (
  app: App,
  plan: ReadonlyArray<Kind>,
  elsewhere: boolean,
): string => {
  const id = `run_${app.sim.runs.length + 1}`;

  const steps: ReadonlyArray<StepCall> = plan.map((kind) => ({
    _tag: stepOf[kind],
  }));

  const template = claimedRun({
    id,
    steps,
    machine: elsewhere ? "worker-b" : undefined,
    leaseUntil: 0,
  });

  app.sim.runs.push({
    id,
    template,
    steps: steps.length,
    elsewhere,
    state: "queued",
    attempt: 0,
    until: 0,
    refused: false,
    finishKey: undefined,
    result: undefined,
  });

  return id;
};

const runsHost = host<App, Act, string, Snap>({
  open: (ctx) => makeApp(ctx.seed.toString()),
  act: async (app, a) => {
    switch (a.op) {
      case "queue": {
        const id = enqueue(app, a.plan, a.elsewhere);

        await settle(app);

        return id;
      }

      case "nudge": {
        const server = app.server;

        if (server === null) return "skipped";

        await run(app, server.client["worker.nudge"]());
        await settle(app);

        return "nudged";
      }

      case "lanes": {
        app.sim.placement = {
          lanes: a.lanes,
          takesRuns: a.takes,
          takesSessions: false,
          herdrHome: false,
        };
        app.sim.peakLanes = Math.max(app.sim.peakLanes, a.lanes);

        return "lanes";
      }

      case "sloppy": {
        app.sim.sloppy = a.on;

        return "sloppy";
      }

      case "cancel": {
        const server = app.server;

        if (server === null) return "skipped";

        const wins = !stepsDone(app, a.run);

        const exit = await run(
          app,
          server.client["worker.cancelRun"]({ run: runId(a.run) }),
        );

        app.cancels.push({
          run: a.run,
          epoch: server.epoch,
          wins,
          ok: Exit.isSuccess(exit),
        });

        await settle(app);

        return "cancelled";
      }

      case "drop": {
        const pair = app.net.pairs.at(-1);

        if (pair === undefined || pair.isClosed()) return "skipped";

        await Effect.runPromise(pair.close);
        await settle(app);

        return "dropped";
      }

      case "hangup": {
        // What a SIGHUP does, through the worker's own handle on it, so a
        // trial never signals the whole test process
        if (app.hungUpAt !== null) return "skipped";

        await settle(app);
        app.hungUpAt = app.sim.claims.length;

        await run(
          app,
          Effect.flatMap(Worker, (worker) => worker.hangup),
        );
        await settle(app);

        return "hung up";
      }

      case "hangupInClaim": {
        // A SIGHUP while a claim has leased runs and not yet answered: the
        // drain waits for it, and the runs it leased are never started
        if (app.hungUpAt !== null || app.server === null) return "skipped";

        await settle(app);

        enqueue(app, ["ok"], false);
        app.sim.lastClaim = [];

        const hold = Deferred.makeUnsafe<void>();

        app.sim.hold = hold;

        await run(app, app.server.client["worker.nudge"]());
        await settle(app);

        app.handedBack.push(...app.sim.lastClaim);
        app.hungUpAt = app.sim.claims.length;

        await run(
          app,
          Effect.flatMap(Worker, (worker) => worker.hangup),
        );
        await settle(app);

        app.sim.hold = undefined;
        Deferred.doneUnsafe(hold, Exit.void);
        await settle(app);

        return "hung up in a claim";
      }

      case "tick": {
        // Time moves a second at a time with the frames in flight delivered
        // between, as in life; one jump would time out a ping before its pong
        for (let second = 0; second < a.ms / 1_000; second++) {
          await Effect.runPromise(
            Effect.provide(TestClock.adjust(1_000), app.clock),
          );
          await settle(app);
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

    const described =
      app.server === null
        ? null
        : await run(app, app.server.client["worker.describe"]());

    const pair = app.net.pairs.at(-1);

    return {
      epoch: app.net.pairs.length,
      up: app.server !== null && pair !== undefined && !pair.isClosed(),
      running:
        described !== null && Exit.isSuccess(described)
          ? described.value.runs.map(String)
          : null,
      runs: app.sim.runs.map((found) => ({
        id: found.id,
        state: found.state,
        attempt: found.attempt,
        refused: found.refused,
        steps: found.steps,
        result: found.result,
        done: stepsDone(app, found.id),
      })),
      claims: app.sim.claims.map((claim) => ({ ...claim })),
      progress: app.sim.progress.map((call) => ({ ...call })),
      finishes: app.sim.finishes.map((call) => ({ ...call })),
      lostOn: [...app.sim.lostOn],
      touched: [...app.sim.touched.keys()],
      executed: app.executed.map((step) => ({ ...step })),
      cancels: app.cancels.map((cancel) => ({ ...cancel })),
      hungUpAt: app.hungUpAt,
      handedBack: [...app.handedBack],
      peakLanes: app.sim.peakLanes,
    };
  },
  close: async (app) => {
    // A run in hand tells the server it was interrupted, which a frozen clock
    // would never time out if the link is already gone, so time moves meanwhile
    let closed = false;

    const closing = Effect.runPromise(
      Scope.close(app.scope, Exit.void),
    ).finally(() => {
      closed = true;
    });

    for (let second = 0; second < 15 && !closed; second++) {
      await Effect.runPromise(
        Effect.provide(TestClock.adjust(1_000), app.clock),
      );
      await settle(app);
    }

    await closing;
  },
});

const plans: ReadonlyArray<ReadonlyArray<Kind>> = [
  ["ok"],
  ["ok"],
  ["quiet", "ok"],
  ["slow"],
  ["slow"],
  ["hang"],
  ["ok", "hang"],
  ["ok", "slow"],
  ["flaky", "ok"],
  ["bad"],
  ["ok", "bad", "ok"],
];

const ticks = [1_000, 6_000, 31_000] as const;

export default test<Act, undefined, { runtime: typeof runsHost }>({
  id: "worker-runtime",
  maxSteps: 16,
  hosts: { runtime: runsHost },
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.runtime;
    const queued = snap?.runs.length ?? 0;

    const queue: Array<Choice<Act>> =
      queued >= 8
        ? []
        : plans.flatMap((plan) => [
            choice<Act>({ op: "queue", plan, elsewhere: false }, 3),
            choice<Act>({ op: "queue", plan, elsewhere: true }, 1),
          ]);

    const cancels = (snap?.running ?? []).map((id) =>
      choice<Act>({ op: "cancel", run: id }, 2),
    );

    return [
      ...queue,
      ...cancels,
      choice<Act>({ op: "nudge" }, 4),
      ...[0, 1, 2, 3].map((lanes) =>
        choice<Act>({ op: "lanes", lanes, takes: true }, 1),
      ),
      choice<Act>({ op: "lanes", lanes: 2, takes: false }, 1),
      choice<Act>({ op: "sloppy", on: true }),
      choice<Act>({ op: "sloppy", on: false }),
      choice<Act>({ op: "drop" }, 2),
      choice<Act>({ op: "hangup" }, 1),
      choice<Act>({ op: "hangupInClaim" }, 2),
      ...ticks.map((ms) => choice<Act>({ op: "tick", ms }, 3)),
      choice<Act>({ op: "tick", ms: 61_000 }),
      choice<Act>({ op: "reach", on: false }),
      choice<Act>({ op: "reach", on: true }, 2),
    ];
  },
  act(w, a) {
    w.hosts.runtime.send(a);
  },
  check(w) {
    const snap = w.snapshots.runtime;
    const view = (id: string) => snap.runs.find((found) => found.id === id);

    for (const claim of snap.claims) {
      assert(
        claim.takes,
        "no-claim-when-it-takes-no-runs",
        JSON.stringify(claim),
      );

      assert(
        claim.running + claim.asked <= claim.lanes,
        "a-claim-asks-only-for-free-lanes",
        `a claim of ${claim.asked} with ${claim.running} running, on ${claim.lanes} lanes`,
      );
    }

    if (snap.running !== null)
      assert(
        snap.running.length <= snap.peakLanes,
        "running-runs-never-exceed-the-lanes-it-was-given",
        `${snap.running.length} running, at most ${snap.peakLanes} lanes ever`,
      );

    if (snap.hungUpAt !== null)
      assert(
        snap.claims.length === snap.hungUpAt,
        "a-hung-up-worker-claims-nothing-more",
        `${snap.claims.length} claims, ${snap.hungUpAt} when it was hung up`,
      );

    for (const id of snap.handedBack) {
      assert(
        !snap.executed.some((step) => step.run === id) &&
          !snap.touched.includes(id) &&
          (snap.running === null || !snap.running.includes(id)),
        "a-run-leased-while-draining-is-never-started",
        `${id} was leased by a claim in flight at the SIGHUP, and started`,
      );

      assert(
        view(id)?.state === "queued",
        "a-run-leased-while-draining-goes-back-to-the-queue",
        `${id} is ${view(id)?.state}`,
      );
    }

    for (const found of snap.runs.filter((candidate) => candidate.refused)) {
      assert(
        !snap.executed.some((step) => step.run === found.id),
        "a-refused-run-never-runs",
        `${found.id} ran a step`,
      );

      assert(
        !snap.touched.includes(found.id),
        "a-refused-run-is-never-reported-on",
        `${found.id} had a call`,
      );

      assert(
        snap.running === null || !snap.running.includes(found.id),
        "a-refused-run-is-never-running",
        found.id,
      );
    }

    for (const found of snap.runs) {
      const finishes = snap.finishes.filter((call) => call.run === found.id);

      assert(
        new Set(finishes.map((call) => call.key)).size <= 1,
        "a-run-finishes-under-one-key",
        `${found.id}: ${finishes.map((call) => call.key).join(", ")}`,
      );

      for (const call of finishes) {
        assert(
          !call.afterLost,
          "no-finish-after-the-lease-was-lost",
          `${found.id} finished on epoch ${call.epoch} after being told it lost the lease`,
        );

        if (call.result === "cancelled")
          assert(
            snap.cancels.some((cancel) => cancel.run === found.id && cancel.ok),
            "cancelled-only-when-cancelled",
            found.id,
          );
      }

      const seen = new Map<string, number>();

      const steps = snap.progress
        .filter((call) => call.run === found.id)
        .filter((call) => {
          const first = !seen.has(call.key);

          seen.set(call.key, call.step);

          return first;
        });

      for (const attempt of new Set(steps.map((call) => call.attempt))) {
        const order = steps
          .filter((call) => call.attempt === attempt)
          .map((call) => call.step);

        expect(
          order,
          `${found.id} attempt ${attempt} reports its steps in order`,
        ).toEqual(order.toSorted((a, b) => a - b));
      }
    }

    for (const cancel of snap.cancels.filter(
      (candidate) => candidate.ok && candidate.wins,
    )) {
      const found = view(cancel.run);

      const accepted = snap.finishes.find(
        (call) => call.run === cancel.run && call.accepted,
      );

      if (accepted !== undefined)
        assert(
          accepted.result === "cancelled",
          "a-cancelled-run-finishes-cancelled",
          `${cancel.run} finished ${accepted.result}`,
        );

      const lost = snap.lostOn.some((entry) =>
        entry.startsWith(`${cancel.run}@`),
      );

      const disturbed = snap.epoch !== cancel.epoch || !snap.up;

      assert(
        accepted !== undefined ||
          lost ||
          found?.state === "stolen" ||
          disturbed,
        "a-cancelled-run-ends-on-an-undisturbed-link",
        `${cancel.run} (${found?.state}) is still going`,
      );
    }
  },
});
