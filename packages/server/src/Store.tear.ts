/**
 * A Tear model of the run lifecycle: workers claiming, finishing, cancelling,
 * requeueing and losing runs, heals of failures and their retries, two calls
 * at a time, against the real store in memory. It checks that the same work
 * never runs twice at once, and that a failure's state follows what's still
 * healing or retrying it.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Domain } from "@upkeep/api";
import { Effect, Exit, Layer, Option } from "effect";
import { Store } from "./Store";
import {
  active,
  nameRun,
  openStore,
  runId,
  runOn,
  viewRuns,
  type RunView,
  type StoreApp,
} from "./tear-store";

type Job = "bump" | "deps";

type Worker = "w1" | "w2";

type Act =
  | { op: "queue"; job: Job; repo: string | null }
  | { op: "claim"; worker: Worker }
  | { op: "finish"; run: number; outcome: "succeeded" | "failed" }
  | { op: "heal"; run: number }
  | { op: "cancel"; run: number }
  | { op: "requeue"; run: number }
  | { op: "lost" }
  /** Run a failure again by hand, as the dashboard's Run again does. */
  | { op: "again"; run: number }
  /** A running heal queues its failure's job again, as a heal's retry does. */
  | { op: "healRetry"; run: number };

type Reply =
  | { readonly run: number | null }
  | { readonly state: Domain.RunState }
  | { readonly dropped: boolean }
  | { readonly requeued: boolean }
  | { readonly lost: number }
  | { readonly error: string };

interface Snap {
  readonly runs: ReadonlyArray<RunView>;
}

type App = StoreApp<never>;

/** Carry out one action, naming any run it answers with by number. */
const perform = (app: App, a: Act) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const id = (n: number) => runId(app, n);
    const named = (run: Domain.Run): Reply => ({ run: nameRun(app, run.id) });

    switch (a.op) {
      case "queue":
        return named(
          yield* store.queueRun({
            job: a.job,
            trigger: "manual",
            release: null,
            repo: a.repo,
          }),
        );

      case "claim": {
        const run = yield* store.claim(["bump", "deps", "heal"], a.worker);

        return Option.match(run, {
          onNone: (): Reply => ({ run: null }),
          onSome: named,
        });
      }

      case "finish": {
        const current = yield* store.run(id(a.run));

        const done = yield* store.finish(
          current.id,
          current.worker ?? "nobody",
          a.outcome,
          null,
        );

        return { state: done.state };
      }

      case "heal": {
        const failed = yield* store.run(id(a.run));

        return named(
          yield* store.queueRun({
            job: "heal",
            trigger: "schedule",
            release: null,
            heal: {
              of: failed.id,
              job: failed.job,
              target: { kind: "upkeep" },
            },
          }),
        );
      }

      case "cancel": {
        const done = yield* store.cancel(id(a.run), "model");

        return { dropped: done.dropped };
      }

      case "requeue": {
        const current = yield* store.run(id(a.run));

        const again = yield* store.requeue(
          current.id,
          current.worker ?? "nobody",
        );

        return { requeued: Option.isSome(again) };
      }

      case "lost": {
        const lost = yield* store.failLost(app.now.value + 1);

        return { lost: lost.requeued.length + lost.failed.length };
      }

      case "again": {
        const failed = yield* store.run(id(a.run));

        const queued = yield* store.queueRun({
          job: failed.job,
          trigger: "manual",
          release: null,
          repo: failed.repo ?? null,
        });

        yield* store.retried(failed.id, queued.id);

        return named(queued);
      }

      case "healRetry": {
        const heal = yield* store.run(id(a.run));

        // The retry endpoint checks the heal is still running on its worker
        yield* store.claimed(heal.id, heal.worker ?? "nobody");

        const failed = yield* store.run(heal.heal?.of ?? "missing");

        const queued = yield* store.queueRun({
          job: failed.job,
          trigger: "heal",
          release: null,
          repo: failed.repo ?? null,
        });

        yield* store.retried(heal.id, queued.id);

        return named(queued);
      }
    }
  }).pipe(
    Effect.catch((error): Effect.Effect<Reply> =>
      Effect.succeed({ error: error._tag }),
    ),
  );

const store = host<App, Act, Reply, Snap>({
  open: () => openStore(Layer.empty),
  act: async (app, a) => {
    const exit = await runOn(app, perform(app, a));

    return Exit.isSuccess(exit) ? exit.value : { error: "defect" };
  },
  observe: async (app) => ({ runs: await viewRuns(app) }),
  close: (app) => app.runtime.dispose(),
});

const open: ReadonlySet<Domain.RunState> = new Set(Domain.openStates);

export default test<Act, undefined, { store: typeof store }>({
  id: "store-runs",
  maxSteps: 14,
  concurrency: 2,
  hosts: { store },
  choices(w): Choice<Act>[] {
    const runs = w.snapshots.store?.runs ?? [];
    const running = runs.filter((run) => run.state === "running");

    const failed = runs.filter(
      (run) => run.state === "failed" && run.healOf === null,
    );

    const live = runs.filter((run) => active.has(run.state));

    return [
      choice<Act>({ op: "queue", job: "bump", repo: "timmo001/a" }, 2),
      choice<Act>({ op: "queue", job: "bump", repo: "Timmo001/A" }),
      choice<Act>({ op: "queue", job: "bump", repo: null }),
      choice<Act>({ op: "queue", job: "deps", repo: "timmo001/a" }),
      choice<Act>({ op: "claim", worker: "w1" }, 2),
      choice<Act>({ op: "claim", worker: "w2" }, 2),
      ...running.flatMap((run) => [
        choice<Act>({ op: "finish", run: run.n, outcome: "succeeded" }),
        choice<Act>({ op: "finish", run: run.n, outcome: "failed" }, 2),
        choice<Act>({ op: "requeue", run: run.n }),
      ]),
      ...failed.map((run) => choice<Act>({ op: "heal", run: run.n }, 2)),
      ...runs
        .filter((run) => run.healOf === null && open.has(run.state))
        .map((run) => choice<Act>({ op: "again", run: run.n })),
      ...running
        .filter((run) => run.healOf !== null)
        .map((run) => choice<Act>({ op: "healRetry", run: run.n }, 2)),
      ...live.map((run) => choice<Act>({ op: "cancel", run: run.n })),
      ...(running.length > 0 ? [choice<Act>({ op: "lost" })] : []),
    ];
  },
  act(w, a) {
    w.hosts.store.send(a);
  },
  check(w) {
    const runs = w.snapshots.store.runs;
    const byN = new Map(runs.map((run) => [run.n, run]));

    const going = (n: number | null) => {
      const state = n === null ? undefined : byN.get(n)?.state;

      return state !== undefined && active.has(state);
    };

    const stateOf = (n: number | null) =>
      n === null ? "none" : (byN.get(n)?.state ?? "gone");

    // Never the same work twice at once: one running run per job and
    // repository, which GitHub names ignoring case
    const working = runs
      .filter((run) => run.state === "running" && run.job !== "heal")
      .map((run) => `${run.job} ${run.repo?.toLowerCase() ?? "*"}`);

    expect(working.length, "one-running-per-repo").toEqual(
      new Set(working).size,
    );

    for (const run of runs) {
      assert(
        run.state === "running"
          ? run.worker !== null
          : run.state !== "queued" || run.worker === null,
        "running-has-worker",
        `run ${run.n} is ${run.state} with worker ${run.worker}`,
      );

      assert(
        run.retry === null || byN.has(run.retry),
        "retry-exists",
        `run ${run.n} retries run ${run.retry}, which is gone`,
      );

      // A failure only shows as being healed while one of its heals is going
      if (run.state === "healing" || run.state === "with-agent") {
        assert(
          run.heals.some(going),
          "healing-has-heal",
          `run ${run.n} is ${run.state} with heals ${JSON.stringify(
            run.heals.map((heal) => [heal, stateOf(heal)]),
          )}`,
        );
      }

      // `failed` is a failure nothing is healing or retrying
      if (run.healOf === null && run.state === "failed") {
        const healing = run.heals.find(going) ?? null;

        assert(
          healing === null,
          "failed-not-healing",
          `run ${run.n} is failed while heal ${healing} is ${stateOf(healing)}`,
        );

        assert(
          !going(run.retry),
          "failed-not-retrying",
          `run ${run.n} is failed while its retry ${run.retry} is ${stateOf(run.retry)}`,
        );
      }

      if (run.healOf === null && run.state === "retrying") {
        assert(
          going(run.retry) || run.heals.some(going),
          "retrying-has-retry",
          `run ${run.n} is retrying with retry ${run.retry} (${stateOf(run.retry)})`,
        );
      }

      // A heal's link back to its failure goes both ways
      if (run.healOf !== null) {
        const of = byN.get(run.healOf);

        assert(
          of === undefined || of.heals.includes(run.n),
          "heal-linked",
          `heal ${run.n} isn't in run ${run.healOf}'s heals`,
        );
      }
    }
  },
});
