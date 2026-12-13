/**
 * A Tear model of heals that wait for a consumer's daily limit: runs fail in
 * consumers and are followed as the finish handler does, the once-a-minute
 * pass queues the waiting heals whose limit freed up, and days go by. A
 * waiting heal always holds a failure that shows it's waiting, and no heal
 * goes on for a failure something already settled.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Domain } from "@upkeep/api";
import { ConfigProvider, Effect, Exit, Layer, Option } from "effect";
import { followEnded, healWaitingOnce } from "./Server";
import { Store } from "./Store";
import {
  nameRun,
  openStore,
  runId,
  runOn,
  viewRuns,
  type RunView,
  type StoreApp,
} from "./tear-store";
import { Triage } from "./Triage";

const consumers = {
  a: ["timmo001/a"],
  b: ["timmo001/b"],
  both: ["timmo001/a", "timmo001/b"],
} as const;

type Consumers = keyof typeof consumers;

type Act =
  | { op: "queue" }
  | { op: "claim" }
  | { op: "fail"; run: number; in: Consumers }
  | { op: "pass"; run: number }
  | { op: "tick" }
  | { op: "day" };

type Reply =
  | { readonly run: number | null }
  | { readonly state: Domain.RunState }
  | { readonly done: boolean }
  | { readonly error: string };

interface Waiting {
  readonly repo: string;
  readonly run: number;
}

interface Snap {
  readonly runs: ReadonlyArray<RunView>;
  readonly waiting: ReadonlyArray<Waiting>;
}

type App = StoreApp<Triage>;

const day = 24 * 60 * 60 * 1000;

/** Carry out one action, naming any run it answers with by number. */
const perform = (app: App, a: Act) =>
  Effect.gen(function* () {
    const store = yield* Store;

    switch (a.op) {
      case "queue": {
        const run = yield* store.queueRun({
          job: "bump",
          trigger: "schedule",
          release: null,
        });

        return { run: nameRun(app, run.id) };
      }

      case "claim": {
        const run = yield* store.claim(["bump", "heal"], "w1");

        return {
          run: Option.getOrNull(Option.map(run, ({ id }) => nameRun(app, id))),
        };
      }

      case "fail":
      case "pass": {
        const current = yield* store.run(runId(app, a.run));
        const failed = a.op === "fail";

        const ended = yield* store.finish(
          current.id,
          current.worker ?? "nobody",
          failed ? "failed" : "succeeded",
          null,
        );

        // As the finish handler does, with the consumers a bump failed in
        yield* followEnded(
          ended,
          failed && current.heal === null ? consumers[a.in] : [],
        );

        return { state: ended.state };
      }

      case "tick":
        yield* healWaitingOnce();

        return { done: true };

      case "day":
        app.now.value += day;

        return { done: true };
    }
  }).pipe(
    Effect.catch((error): Effect.Effect<Reply> =>
      Effect.succeed({ error: error._tag }),
    ),
  );

const healer = host<App, Act, Reply, Snap>({
  open: () =>
    openStore(
      Layer.mergeAll(
        Triage.none,
        // One heal a day, so a second failure in a day has to wait
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ UPKEEP_HEALS_PER_DAY: 1 }),
        ),
      ),
    ),
  act: async (app, a) => {
    const exit = await runOn(app, perform(app, a));

    return Exit.isSuccess(exit) ? exit.value : { error: "defect" };
  },
  observe: async (app) => {
    const runs = await viewRuns(app);

    const exit = await runOn(
      app,
      Effect.gen(function* () {
        return yield* (yield* Store).waiting();
      }),
    );

    if (Exit.isFailure(exit)) throw new Error("Couldn't list waiting heals");

    return {
      runs,
      waiting: exit.value.map((entry) => ({
        repo: entry.repo,
        run: nameRun(app, entry.run),
      })),
    };
  },
  close: (app) => app.runtime.dispose(),
});

const settled: ReadonlySet<string> = new Set(["healed", "recovered"]);

const open: ReadonlySet<string> = new Set(Domain.openStates);

export default test<Act, undefined, { healer: typeof healer }>({
  id: "waiting-heals",
  maxSteps: 16,
  hosts: { healer },
  choices(w): Choice<Act>[] {
    const runs = w.snapshots.healer?.runs ?? [];
    const running = runs.filter((run) => run.state === "running");

    return [
      choice<Act>({ op: "queue" }, 2),
      choice<Act>({ op: "claim" }, 2),
      ...running.flatMap((run) => [
        choice<Act>({ op: "fail", run: run.n, in: "a" }, 2),
        choice<Act>({ op: "fail", run: run.n, in: "b" }),
        choice<Act>({ op: "fail", run: run.n, in: "both" }),
        choice<Act>({ op: "pass", run: run.n }),
      ]),
      choice<Act>({ op: "tick" }),
      choice<Act>({ op: "day" }),
    ];
  },
  act(w, a) {
    w.hosts.healer.send(a);
  },
  check(w) {
    const { runs, waiting } = w.snapshots.healer;
    const byN = new Map(runs.map((run) => [run.n, run]));

    // A heal waits for a failure nothing has settled; it may show another
    // heal under way, for a consumer whose heals hadn't run out
    for (const entry of waiting) {
      const state = byN.get(entry.run)?.state ?? "gone";

      assert(
        open.has(state),
        "waiting-holds-failure",
        `a heal waits for ${entry.repo} on run ${entry.run}, which is ${state}`,
      );
    }

    for (const run of runs) {
      // A heal dropped before it started is unlinked from what it was for
      assert(
        run.heals.every((heal) => byN.has(heal)),
        "heals-exist",
        `run ${run.n} links heals ${JSON.stringify(run.heals)}, some gone`,
      );

      assert(
        run.state !== "healed" || run.heals.length > 0,
        "healed-had-heal",
        `run ${run.n} is healed with no heal`,
      );

      if (run.state === "heal-waiting")
        assert(
          waiting.some((entry) => entry.run === run.n),
          "held-is-waiting",
          `run ${run.n} shows heal-waiting with no heal waiting for it`,
        );

      // A heal still to start is for a failure nothing has settled yet; one
      // already running is left to finish
      if (run.healOf !== null && run.state === "queued") {
        const of = byN.get(run.healOf)?.state ?? "gone";

        assert(
          !settled.has(of),
          "heal-for-open-failure",
          `heal ${run.n} is ${run.state} for run ${run.healOf}, already ${of}`,
        );
      }
    }
  },
});
