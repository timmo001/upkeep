/**
 * A Tear model of healing failures as the server's finish handler does:
 * finish the run, then queue its heal or join one under way. Two workers'
 * runs of one job can fail in the same moment, so a round finishes two at
 * once against the real store in memory, and one fault should still get one
 * heal.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Domain } from "@upkeep/api";
import { Effect, Exit, Option } from "effect";
import { healEnded } from "./Server";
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
import { Triage } from "./Triage";

type Act =
  | { op: "queue"; repo: string }
  | { op: "claim"; worker: "w1" | "w2" }
  | { op: "fail"; run: number }
  | { op: "pass"; run: number };

type Reply =
  | { readonly run: number | null }
  | { readonly state: Domain.RunState }
  | { readonly error: string };

interface Snap {
  readonly runs: ReadonlyArray<RunView>;
}

type App = StoreApp<Triage>;

/** Carry out one action, naming any run it answers with by number. */
const perform = (app: App, a: Act) =>
  Effect.gen(function* () {
    const store = yield* Store;

    switch (a.op) {
      case "queue": {
        const run = yield* store.queueRun({
          job: "deps",
          trigger: "schedule",
          release: null,
          repo: a.repo,
        });

        return { run: nameRun(app, run.id) };
      }

      case "claim": {
        const run = yield* store.claim(["deps", "heal"], a.worker);

        return {
          run: Option.getOrNull(Option.map(run, ({ id }) => nameRun(app, id))),
        };
      }

      case "fail":
      case "pass": {
        const current = yield* store.run(runId(app, a.run));

        const ended = yield* store.finish(
          current.id,
          current.worker ?? "nobody",
          a.op === "fail" ? "failed" : "succeeded",
          null,
        );

        // As the finish handler does, with no consumers: an Upkeep heal
        yield* healEnded(ended, []);

        return { state: ended.state };
      }
    }
  }).pipe(
    Effect.catch((error): Effect.Effect<Reply> =>
      Effect.succeed({ error: error._tag }),
    ),
  );

const healer = host<App, Act, Reply, Snap>({
  open: () => openStore(Triage.none),
  act: async (app, a) => {
    const exit = await runOn(app, perform(app, a));

    return Exit.isSuccess(exit) ? exit.value : { error: "defect" };
  },
  observe: async (app) => ({ runs: await viewRuns(app) }),
  close: (app) => app.runtime.dispose(),
});

export default test<Act, undefined, { healer: typeof healer }>({
  id: "one-heal-per-fault",
  maxSteps: 12,
  concurrency: 2,
  hosts: { healer },
  choices(w): Choice<Act>[] {
    const runs = w.snapshots.healer?.runs ?? [];
    const running = runs.filter((run) => run.state === "running");

    return [
      choice<Act>({ op: "queue", repo: "timmo001/a" }),
      choice<Act>({ op: "queue", repo: "timmo001/b" }),
      choice<Act>({ op: "claim", worker: "w1" }, 2),
      choice<Act>({ op: "claim", worker: "w2" }, 2),
      ...running
        .filter((run) => run.job === "deps")
        .map((run) => choice<Act>({ op: "fail", run: run.n }, 3)),
      ...running.map((run) => choice<Act>({ op: "pass", run: run.n })),
    ];
  },
  act(w, a) {
    w.hosts.healer.send(a);
  },
  check(w) {
    const going = w.snapshots.healer.runs.filter(
      (run) => run.job === "heal" && active.has(run.state),
    );

    // A failure while a heal of the same job and target is under way joins
    // it, so one fault never has two heals going
    const targets = going.map((run) => run.target);

    assert(
      targets.length === new Set(targets).size,
      "one-heal-per-target",
      `heals going: ${JSON.stringify(going.map((run) => [run.n, run.healOf, run.state]))}`,
    );
  },
});
