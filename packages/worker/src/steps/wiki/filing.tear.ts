/**
 * A Tear model of "a failing filing can't loop": the real `wiki-filing` step
 * over the Wiki's real `layerSql` and a real git checkout whose remote can
 * refuse pushes, and the real Runs service, its gate and its tables over
 * `:memory:`, each on its own test clock that the model moves together. The
 * model plays the trigger and the worker: it fires the automation, claims its
 * runs from Runs, runs the step's `check` and `act` in the Wiki's runtime
 * under that run, and finishes it with how the step went.
 *
 * Seeded actions: proposals arrive (one at a time or twelve at once), the
 * remote starts or stops refusing pushes, the clock moves, the automation
 * fires, a worker claims and runs what's queued.
 *
 * It checks that the step itself never queues a run (the open runs are the
 * same before and after it); that no more than twelve filing runs start in any
 * hour; that after a failure the next firing is deferred by the gate's
 * backoff, never queued; that once landing works, a run lands the oldest
 * proposals that can land together (the run of headings of the one page up to
 * the first repeat, as the model's own queue works out) up to its batch and no
 * more, so every queued proposal lands in the end, or is set aside when its
 * heading landed since it was proposed; and that a failed landing loses no
 * proposal but one set aside.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-service-constructor-imports -- the definition is plain data the real parser decodes, and `makeCurrent` is the runtime's test fixture for what a step sees */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { CoordinatorId, MachineId, WikiPath } from "@upkeep/api/ids";
import { Fired, type Run } from "@upkeep/api/runs/Schema";
import { StepCall, type Finding, type StepOutcome } from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { definitionOf } from "@upkeep/server/runs/fixtures";
import { Fixture, layer as runsLayer } from "@upkeep/server/runs/testing";
import {
  allowPushes,
  layer as wikiLayer,
  refusePushes,
} from "@upkeep/server/wiki/testing";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Random,
  Result,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { defaultBatch } from "./filing.ts";
import { step } from "./index.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId);
const wikiPath = Schema.decodeUnknownSync(WikiPath);
const machine = MachineId.make("alpha");

const headings = ["Alpha", "Beta", "Gamma"] as const;

const page = [
  "# P0",
  "",
  "A page.",
  "",
  "### Alpha",
  "",
  "Kind: fact",
  "Says: Original alpha.",
  "",
  "### Beta",
  "",
  "Kind: fact",
  "Says: Original beta.",
  "",
].join("\n");

const hour = 60 * 60 * 1000;
const minute = 60 * 1000;
const backoffBase = 5 * minute;
const backoffCap = hour;
const hourlyCap = 12;

type Act =
  | { op: "propose"; count: 1 | 12; heading: (typeof headings)[number] }
  | { op: "push"; allow: boolean }
  | { op: "advance"; minutes: number }
  | { op: "fire" }
  | { op: "work" };

const WorkRun = Schema.Struct({
  at: Schema.Number,
  queuedBefore: Schema.Number,
  queuedAfter: Schema.Number,
  opensBefore: Schema.Number,
  opensDuring: Schema.Number,
  outcome: Schema.String,
  findings: Schema.Number,
  landed: Schema.Number,
  finished: Schema.Boolean,
});

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("fire"),
    at: Schema.Number,
    decision: Schema.String,
  }),
  Schema.Struct({ op: Schema.Literal("work"), runs: Schema.Array(WorkRun) }),
  Schema.Struct({ op: Schema.Literal("other") }),
]);

const decodeReply = Schema.decodeUnknownSync(Reply);

type Reply = typeof Reply.Type;

interface Snap {
  readonly queued: number;
  readonly proposals: number;
}

interface State {
  allow: boolean;
  /** When each filing run started, for the hourly cap. */
  started: Array<number>;
  failures: number;
  backoffUntil: number;
  proposed: number;
  /** The queued proposals, oldest first, all on the one page, each with how many times its heading had landed when it was proposed. */
  queue: Array<{ readonly heading: string; readonly version: number }>;
  /** How many times each heading has landed. */
  versions: Record<string, number>;
  landed: number;
  failedRuns: number;
  deferred: number;
}

const definition = definitionOf({
  id: "wiki-filing",
  title: "Wiki filing",
  triggers: [{ _tag: "Upkeep", event: "wiki.proposed" }],
  steps: [{ _tag: "wiki-filing" }],
});

const makeWiki = () =>
  ManagedRuntime.make(
    Layer.merge(wikiLayer({ files: { "notes/p0.md": page } }), runLogLayer),
  );

const makeRuns = () => ManagedRuntime.make(runsLayer());

interface App {
  readonly wiki: ReturnType<typeof makeWiki>;
  readonly runs: ReturnType<typeof makeRuns>;
  readonly seed: string;
  readonly calls: { n: number; tokens: number };
}

const upkeepEvent = Fired.cases.Upkeep.make({ event: "wiki.proposed" });

const call = StepCall.cases["wiki-filing"].make({});

/** The step's check, then its act when it found something, as the executor runs them. */
const runStep = (run: Run) =>
  Effect.gen(function* () {
    const current = makeCurrent(run, "wiki-filing");

    const context = {
      run: run.id,
      automation: run.automation,
      coordinator: run.coordinator,
      machine: current.machine,
      bindings: run.bindings,
      hold: run.hold,
    };

    const findings: ReadonlyArray<Finding> = yield* step.check(call, context);

    if (findings.length === 0) return { outcome: "nothing", findings: 0 };

    const outcome: StepOutcome = yield* step.act(findings, call, context);

    return { outcome: outcome.outcome, findings: findings.length };
  }).pipe(Effect.provideService(CurrentRun, makeCurrent(run, "wiki-filing")));

/**
 * Moves the wiki's test clock on while the step runs: a fetch that fails once
 * is tried again after a wait on that clock, which nothing else moves.
 */
const movingClock = TestClock.withLive(Effect.sleep("50 millis")).pipe(
  Effect.andThen(TestClock.adjust(Duration.seconds(1))),
  Effect.forever,
);

const performWork = async (app: App): Promise<Reply> => {
  const claimed = await app.runs.runPromise(
    Effect.flatMap(Runs, (runs) => runs.claim({ machine, lanes: 1 })),
  );

  const results: Array<typeof WorkRun.Type> = [];

  for (const run of claimed) {
    const at = await app.runs.runPromise(Clock.currentTimeMillis);

    const queued = () =>
      app.wiki.runPromise(
        Effect.flatMap(Wiki, (wiki) => wiki.proposals()).pipe(
          Effect.map(
            (all) =>
              all.filter((proposal) => proposal.state === "queued").length,
          ),
        ),
      );

    const opens = () =>
      app.runs.runPromise(
        Effect.flatMap(Runs, (runs) => runs.list({})).pipe(
          Effect.map((all) => all.length),
        ),
      );

    const queuedBefore = await queued();
    const opensBefore = await opens();

    const exit = await app.wiki.runPromiseExit(
      Effect.result(runStep(run)).pipe(
        Random.withSeed(`${app.seed}:${app.calls.n++}`),
        Effect.raceFirst(movingClock),
      ),
    );

    if (!Exit.isSuccess(exit)) throw new Error("the step died");

    const opensDuring = await opens();
    const queuedAfter = await queued();

    const outcome = Result.isSuccess(exit.value)
      ? exit.value.success.outcome
      : "failed";

    const finished = await app.runs.runPromiseExit(
      Effect.flatMap(Runs, (runs) =>
        runs.finish({
          key: `${run.id}:finish`,
          run: run.id,
          machine,
          result: outcome === "failed" ? "failed" : "done",
          summary: outcome,
          steps: [],
          outputs: [],
          agent: false,
        }),
      ),
    );

    results.push({
      at,
      queuedBefore,
      queuedAfter,
      opensBefore,
      opensDuring,
      outcome,
      findings: Result.isSuccess(exit.value) ? exit.value.success.findings : 0,
      landed: queuedBefore - queuedAfter,
      finished: Exit.isSuccess(finished),
    });

    // Runs orders recent results by time, then by id: a second apart keeps
    // the order the runs ended in, as real runs are.
    await advance(app, Duration.seconds(1));
  }

  return { op: "work", runs: results };
};

const proposeOne = async (app: App, heading: (typeof headings)[number]) => {
  await app.wiki.runPromise(
    Effect.flatMap(Wiki, (wiki) =>
      wiki.propose({
        path: wikiPath("notes/p0"),
        kind: "fix",
        heading,
        text: `Kind: fact\nSays: T${app.calls.tokens++}`,
        why: "it changed",
        by: { coordinator: coordinator("upkeep") },
      }),
    ).pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

  // Proposals are taken oldest first, so each needs a time of its own
  await app.wiki.runPromise(TestClock.adjust(Duration.millis(1)));
};

const advance = async (app: App, by: Duration.Duration) => {
  await app.wiki.runPromise(TestClock.adjust(by));
  await app.runs.runPromise(TestClock.adjust(by));
  await app.runs.runPromise(Effect.yieldNow);
};

const filingHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const app: App = {
      wiki: makeWiki(),
      runs: makeRuns(),
      seed: ctx.seed.toString(),
      calls: { n: 0, tokens: 0 },
    };

    await app.runs.runPromise(
      Effect.gen(function* () {
        const fixture = yield* Fixture;

        yield* fixture.put(definition);
        yield* fixture.connect(machine, { steps: ["wiki-filing"] });
      }),
    );

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    switch (a.op) {
      case "propose":
        for (let index = 0; index < a.count; index++)
          await proposeOne(app, a.heading);

        return { op: "other" };

      case "push":
        await app.wiki.runPromise(a.allow ? allowPushes : refusePushes);

        return { op: "other" };

      case "advance":
        await advance(app, Duration.minutes(a.minutes));

        return { op: "other" };

      case "fire": {
        const queued = await app.runs.runPromise(
          Effect.flatMap(Runs, (runs) =>
            runs.queue({ automation: definition.id, fired: upkeepEvent }),
          ).pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
        );

        return {
          op: "fire",
          at: await app.runs.runPromise(Clock.currentTimeMillis),
          decision: queued.decision._tag,
        };
      }

      case "work":
        return performWork(app);
    }
  },
  observe: async (app): Promise<Snap> => {
    const all = await app.wiki.runPromise(
      Effect.flatMap(Wiki, (wiki) => wiki.proposals()),
    );

    return {
      queued: all.filter((proposal) => proposal.state === "queued").length,
      proposals: all.length,
    };
  },
  close: async (app) => {
    await app.wiki.dispose();
    await app.runs.dispose();
  },
});

export default test<Act, State, { filing: typeof filingHost }>({
  id: "wiki-filing",
  maxSteps: 30,
  hosts: { filing: filingHost },
  state: () => ({
    allow: true,
    started: [],
    failures: 0,
    backoffUntil: 0,
    proposed: 0,
    queue: [],
    versions: {},
    landed: 0,
    failedRuns: 0,
    deferred: 0,
  }),
  choices(): Array<Choice<Act>> {
    return [
      ...headings.map((heading) =>
        choice<Act>({ op: "propose", count: 1, heading }, 3),
      ),
      choice<Act>({ op: "propose", count: 12, heading: "Alpha" }),
      choice<Act>({ op: "push", allow: false }, 2),
      choice<Act>({ op: "push", allow: true }, 2),
      choice<Act>({ op: "advance", minutes: 1 }, 2),
      choice<Act>({ op: "advance", minutes: 6 }, 2),
      choice<Act>({ op: "advance", minutes: 61 }),
      choice<Act>({ op: "fire" }, 4),
      choice<Act>({ op: "work" }, 4),
    ];
  },
  act(w, a) {
    if (a.op === "push") w.state.allow = a.allow;

    if (a.op === "propose") {
      w.state.proposed += a.count;

      for (let index = 0; index < a.count; index++)
        w.state.queue.push({
          heading: a.heading,
          version: w.state.versions[a.heading] ?? 0,
        });
    }

    w.hosts.filing.send(a);
  },
  reply(w, _sent, rawReply) {
    const reply = decodeReply(rawReply);
    const { state } = w;

    if (reply.op === "fire") {
      if (reply.decision === "Deferred") state.deferred += 1;

      if (reply.decision === "Queued")
        assert(
          reply.at >= state.backoffUntil,
          "a-failure-defers-the-next-run",
          `queued at ${reply.at}, backed off until ${state.backoffUntil}`,
        );

      return;
    }

    if (reply.op !== "work") return;

    for (const run of reply.runs) {
      expect(run.opensDuring, "the-step-queues-nothing").toEqual(
        run.opensBefore,
      );
      expect(run.finished, "a-run-finishes-once-the-step-has").toEqual(true);

      state.started.push(run.at);

      // From the oldest, per page the run up to the first heading repeated, at most the batch
      const taken: Array<(typeof state.queue)[number]> = [];

      for (const entry of state.queue) {
        if (
          taken.length >= defaultBatch ||
          taken.some((each) => each.heading === entry.heading)
        )
          break;

        taken.push(entry);
      }

      // One whose heading landed since it was proposed would overwrite what its proposer never read: it's set aside, landing or not
      const stale = taken.filter(
        (entry) => entry.version !== (state.versions[entry.heading] ?? 0),
      );

      const inHour = state.started.filter(
        (at) => at > run.at - hour && at <= run.at,
      ).length;

      assert(
        inHour <= hourlyCap,
        "at-most-twelve-filing-runs-an-hour",
        `${inHour} started within an hour`,
      );

      if (run.outcome === "failed") {
        state.failedRuns += 1;

        assert(
          !state.allow || run.queuedBefore === 0,
          "landing-that-works-doesnt-fail",
          `failed with the remote taking pushes`,
        );

        expect(run.queuedAfter, "a-failed-landing-loses-nothing").toEqual(
          run.queuedBefore - stale.length,
        );

        state.queue = state.queue.filter((entry) => !stale.includes(entry));
        state.landed += stale.length;
        state.failures += 1;
        state.backoffUntil =
          run.at +
          Math.min(backoffBase * 2 ** (state.failures - 1), backoffCap);

        continue;
      }

      state.failures = 0;
      state.backoffUntil = 0;
      state.landed += run.landed;

      for (const entry of taken)
        if (!stale.includes(entry))
          state.versions[entry.heading] =
            (state.versions[entry.heading] ?? 0) + 1;

      state.queue = state.queue.slice(taken.length);

      expect(
        run.landed,
        "a-run-lands-the-oldest-that-can-land-together-up-to-its-batch",
      ).toEqual(taken.length);
    }
  },
  check(w) {
    const snap = w.snapshots.filing;

    assert(
      snap.queued <= snap.proposals,
      "queued-is-among-the-proposals",
      `${snap.queued} of ${snap.proposals}`,
    );

    expect(w.state.landed + snap.queued, "no-proposal-is-lost").toEqual(
      w.state.proposed,
    );

    if (w.state.failedRuns > 0) w.collect("landing-failed");

    if (w.state.deferred > 0) w.collect("deferred");

    if (w.state.landed > defaultBatch) w.collect("more-than-a-batch-landed");
  },
  cover: { "landing-failed": 1, deferred: 1 },
});
