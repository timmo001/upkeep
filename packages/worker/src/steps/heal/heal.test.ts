/**
 * The `heal` step over the real Runs, Held, Log and StepState: a lost lease is
 * retried once and only once; a rate limit after its retry waits for the
 * next firing until it outlasts GitHub's window; a missing token parks the repository and holds
 * one failure however often it comes back; a failure the rules can't settle
 * goes to the investigator; and a heal's own firing, or a trial, does
 * nothing, so a heal never triggers a heal.
 */
import { expect, test } from "bun:test";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { AutomationId, CoordinatorId, RepoSlug, RunId } from "@upkeep/api/ids";
import { FailedRun, noTrackedRepositories } from "@upkeep/api/runs/heal";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Trigger } from "@upkeep/api/automations/Schema";
import { Fired } from "@upkeep/api/runs/Schema";
import { StepCall, type Finding, type StepContext } from "@upkeep/api/steps";
import { Fixture, definitionOf, start } from "@upkeep/server/runs/testing";
import {
  Fixture as SessionsFixture,
  layer as sessionsLayer,
} from "@upkeep/server/sessions/testing";
import { Effect, DateTime, Layer, ManagedRuntime, Schema } from "effect";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { at, claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";

const input = StepCall.cases.heal.make({});
const repo = RepoSlug.make("timmo001/upkeep");

const encodeFailed = Schema.encodeSync(FailedRun);

const schedule = Fired.cases.Schedule.make({
  cron: "0 * * * *",
  due: DateTime.makeUnsafe("2026-12-19T20:00:00.000Z"),
});

const healFired = Fired.cases.Upkeep.make({ event: "automation.failed" });

const failure = (
  summary: string,
  fired: Fired,
  run = "run_failed_1",
  automation = "releases",
) =>
  encodeFailed({
    run: RunId.make(run),
    automation: AutomationId.make(automation),
    title: "Releases",
    coordinator: CoordinatorId.make("upkeep"),
    summary,
    fired,
  });

const lost = "Lost: the worker stopped sending heartbeats, again";

const noToken =
  "releases: Couldn't get a GitHub token: The GitHub App's private key couldn't sign";

interface Round {
  readonly payload: ReturnType<typeof failure>;
  readonly hold?: boolean;
  /** Null for a failure with no repository. */
  readonly repo?: RepoSlug | null;
  readonly coordinator?: string;
  /** The investigator holds a failure for what it was sent. */
  readonly investigates?: boolean;
  /** The user dismissed every open failure before this run. */
  readonly dismisses?: boolean;
  /** Claimed with the run before it, so its check runs before that run acts. */
  readonly together?: boolean;
  /** When the heal run was queued, which is when its failure happened. */
  readonly failedAt?: number;
}

/**
 * Runs the step once for each failure in turn, in one heal run each, and says what each did and what's left. The investigator is played by holding a failure for each finding sent to it.
 * With `upkeep` there's a coordinator that has Upkeep's repository, with a session to wake; without, nobody has it.
 */
const heals = async (
  rounds: ReadonlyArray<Round>,
  options: { readonly upkeep?: boolean } = {},
) => {
  const runtime = ManagedRuntime.make(
    stepStateLayer.pipe(
      Layer.provideMerge(runLogLayer),
      Layer.provideMerge(sessionsLayer()),
    ),
  );

  const upkeep = CoordinatorId.make("upkeep");

  const arrange = Effect.gen(function* () {
    const coordinators = yield* Coordinators;

    if (options.upkeep !== true) {
      yield* coordinators.update({
        coordinator: upkeep,
        remit: {
          repos: [],
          ownerGlobs: [],
          paths: [],
          machines: [],
          topics: [],
        },
      });

      return;
    }

    yield* (yield* SessionsFixture).connect("alpha");

    const session = yield* (yield* Sessions).start({
      title: "Coordinator: Upkeep",
      role: "coordinator",
      why: "Its own session",
      prompt: "go",
      coordinator: upkeep,
    });

    yield* coordinators.attachSession({
      coordinator: upkeep,
      session: session.id,
    });
  });

  try {
    await runtime.runPromise(arrange);

    await runtime.runPromise(
      Effect.flatMap(Fixture, (fixture) =>
        Effect.andThen(
          fixture.put(definitionOf({ id: "releases" })),
          fixture.put(
            definitionOf({
              id: "heal",
              coordinator: "by-repo",
              triggers: [
                Trigger.cases.Upkeep.make({ event: "automation.failed" }),
              ],
            }),
          ),
        ),
      ),
    );

    const results: Array<{
      readonly found: ReadonlyArray<string>;
      readonly outcome: string;
      readonly passed: number;
      readonly held: number;
    }> = [];

    const summaries: Array<string> = [];

    const prepare = (round: Round, index: number) => {
      const hold = round.hold === true;

      const made = claimedRun({
        id: `run_heal_${index}`,
        automation: "heal",
        steps: [input],
        leaseUntil: start,
        hold,
      });

      const claimed =
        round.failedAt === undefined
          ? made
          : Object.assign({}, made, { queuedAt: at(round.failedAt) });

      const current = makeCurrent(claimed, "heal");
      const bound = round.repo === undefined ? repo : round.repo;

      const context: StepContext = {
        run: claimed.id,
        automation: claimed.automation,
        coordinator:
          round.coordinator === undefined
            ? claimed.coordinator
            : CoordinatorId.make(round.coordinator),
        machine: current.machine,
        bindings: {
          ...(bound !== null && { repo: bound }),
          payload: round.payload,
        },
        hold,
      };

      return { round, claimed, current, context };
    };

    const prepared = rounds.map(prepare);

    for (let index = 0; index < prepared.length;) {
      // A round that is claimed together with the one before it checks before that one acts
      let end = index + 1;

      while (rounds[end]?.together === true) end++;

      const group = prepared.slice(index, end);

      results.push(
        ...(await runtime.runPromise(
          Effect.gen(function* () {
            const checked: Array<ReadonlyArray<Finding>> = [];

            for (const { round, current, context } of group) {
              if (round.dismisses === true) {
                const held = yield* Held;

                for (const item of yield* held.list({
                  kinds: ["failure"],
                  states: ["open"],
                }))
                  yield* held.withdraw({ held: item.id });
              }

              checked.push(
                yield* step
                  .check(input, context)
                  .pipe(Effect.provideService(CurrentRun, current)),
              );
            }

            const done: Array<{
              readonly found: ReadonlyArray<string>;
              readonly outcome: string;
              readonly passed: number;
              readonly held: number;
            }> = [];

            for (const [position, member] of group.entries()) {
              const { round, claimed, current, context } = member;
              const found = checked[position] ?? [];

              const acted = yield* step
                .act(found, input, context)
                .pipe(Effect.provideService(CurrentRun, current));

              summaries.push(acted.summary);

              if (round.investigates === true && acted.findings.length > 0)
                yield* (yield* Held).hold({
                  kind: "failure",
                  coordinator: claimed.coordinator,
                  title: "Investigated",
                  summary: "What the investigator found.",
                  choices: [],
                  about: { run: claimed.id },
                });

              done.push({
                found: found.map((each) => String(each.kind)),
                outcome: acted.outcome,
                passed: acted.findings.length,
                held: acted.outputs.length,
              });
            }

            return done;
          }),
        )),
      );

      index = end;
    }

    const after = await runtime.runPromise(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const held = yield* Held;

        return {
          woken: (yield* (yield* SessionsFixture).delivered).map(
            (each) => each.message,
          ),
          queued: (yield* runs.list({})).filter(
            (each) => each.automation === "releases",
          ),
          parks: (yield* runs.parks()).map((each) => each.repo),
          failures: yield* held.list({ kinds: ["failure"], states: ["open"] }),
        };
      }),
    );

    return { results, summaries, after };
  } finally {
    await runtime.dispose();
  }
};

test("a lost lease is retried by replaying its firing, once: the same firing failing again goes to the investigator", async () => {
  const { results, after } = await heals([
    { payload: failure(lost, schedule) },
    { payload: failure(lost, schedule, "run_failed_2") },
  ]);

  expect(results.map((each) => each.found)).toEqual([
    ["retry"],
    ["investigate"],
  ]);
  expect(results.map((each) => each.passed)).toEqual([0, 1]);
  expect(after.queued).toHaveLength(1);
});

test("a missing token parks the repository and holds one failure for it, however often it comes back", async () => {
  const { results, after } = await heals([
    { payload: failure(noToken, schedule) },
    { payload: failure(noToken, schedule, "run_failed_2") },
  ]);

  expect(results.map((each) => each.found)).toEqual([["park"], ["park"]]);
  expect(results.map((each) => each.held)).toEqual([1, 0]);
  expect(new Set(after.parks)).toEqual(new Set([repo]));
  expect(after.failures).toHaveLength(1);
  expect(after.failures[0]?.title).toContain("it needs a token");
  expect(after.failures[0]?.choices.map((each) => each.id)).toContain(
    "unpark-retry",
  );
  expect(after.queued).toEqual([]);
});

const stages = ["gh", "packages", "system", "clean"];

const missingTool = (stage: string, tool = "dot") =>
  `machine-stages: dot up ${stage} gave no result: exited with 127: sh: line 1: ${tool}: command not found`;

test("the same missing tool from four automations and two repositories is one decision that covers every run and parks each", async () => {
  const other = RepoSlug.make("timmo001/other");

  const { results, after } = await heals(
    stages.map((stage, index) => ({
      payload: failure(
        missingTool(stage),
        schedule,
        `run_failed_${index}`,
        `machine-xps-${stage}`,
      ),
      repo: index % 2 === 0 ? repo : other,
    })),
  );

  expect(results.map((each) => each.found)).toEqual(stages.map(() => ["park"]));

  expect(after.failures).toHaveLength(1);
  expect(after.failures[0]?.title).toBe(
    "4 automations can't run: they need a tool",
  );

  for (let index = 0; index < stages.length; index++)
    expect(after.failures[0]?.summary).toContain(`run_failed_${index}`);

  expect(after.failures[0]?.summary).toContain(repo);
  expect(after.failures[0]?.summary).toContain(other);
  expect(new Set(after.parks)).toEqual(new Set([repo, other]));
});

test("an empty list wakes the Upkeep coordinator once, however many automations fail, and holds nothing", async () => {
  const { results, after } = await heals(
    ["releases", "drift"].map((automation, index) => ({
      payload: failure(
        `deps: ${noTrackedRepositories}`,
        schedule,
        `run_failed_${index}`,
        automation,
      ),
      repo: null,
    })),
    { upkeep: true },
  );

  expect(results.map((each) => each.outcome)).toEqual(["done", "nothing"]);
  expect(after.woken).toHaveLength(1);
  expect(after.woken[0]).toContain("run_failed_0");
  expect(after.failures).toEqual([]);
  expect(after.parks).toEqual([]);
});

test("with no coordinator for Upkeep, sweeps of three coordinators over an empty list are one decision, and nothing is parked", async () => {
  const { after } = await heals(
    ["upkeep", "general", "groundwork"].map((coordinator, index) => ({
      payload: failure(
        `deps: ${noTrackedRepositories}`,
        schedule,
        `run_failed_${index}`,
        `sweep-${coordinator}`,
      ),
      repo: null,
      coordinator,
    })),
  );

  expect(after.failures).toHaveLength(1);

  for (let index = 0; index < 3; index++)
    expect(after.failures[0]?.summary).toContain(`run_failed_${index}`);

  expect(after.parks).toEqual([]);
});

test("the same error from four automations is one investigator decision that lists the other runs", async () => {
  const flag = (stage: string) =>
    `machine-stages: dot up ${stage} gave no result: exited with 2: Unrecognized flag: --json in command dot up`;

  const { results, after } = await heals(
    stages.map((stage, index) => ({
      payload: failure(
        flag(stage),
        schedule,
        `run_failed_${index}`,
        `machine-xps-${stage}`,
      ),
      investigates: true,
    })),
  );

  expect(results.map((each) => each.found)).toEqual(
    stages.map((_, index) => [index === 0 ? "investigate" : "attach"]),
  );

  expect(results.map((each) => each.passed)).toEqual([1, 0, 0, 0]);
  expect(after.failures).toHaveLength(1);

  for (const index of [1, 2, 3])
    expect(after.failures[0]?.summary).toContain(`run_failed_${index}`);
});

test("look-alike failures with different causes are two decisions", async () => {
  const { after } = await heals([
    { payload: failure(missingTool("gh"), schedule, "run_failed_1", "m-gh") },
    {
      payload: failure(
        missingTool("packages"),
        schedule,
        "run_failed_2",
        "m-packages",
      ),
    },
    {
      payload: failure(
        missingTool("system", "cargo"),
        schedule,
        "run_failed_3",
        "m-system",
      ),
    },
    {
      payload: failure(
        missingTool("clean", "cargo"),
        schedule,
        "run_failed_4",
        "m-clean",
      ),
    },
  ]);

  expect(after.failures.map((each) => each.title).toSorted()).toEqual([
    "2 automations can't run: they need a tool",
    "2 automations can't run: they need a tool",
  ]);

  expect(new Set(after.failures.map((each) => each.about.subject)).size).toBe(
    2,
  );
});

test("a failure the rules can't settle goes to the investigator, and nothing is held or queued", async () => {
  const { results, after } = await heals([
    { payload: failure("Timed out after 30 minutes", schedule) },
  ]);

  expect(results).toEqual([
    { found: ["investigate"], outcome: "done", passed: 1, held: 0 },
  ]);

  expect(after.failures).toEqual([]);
  expect(after.queued).toEqual([]);
});

test("a failure an investigator was already sent since it happened is in hand, and only one from after that is investigated again", async () => {
  const timedOut = "Timed out after 30 minutes";

  const { results, after } = await heals([
    { payload: failure(timedOut, schedule), failedAt: start - 60_000 },
    {
      payload: failure(timedOut, schedule, "run_failed_2"),
      failedAt: start - 30_000,
    },
    {
      payload: failure(timedOut, schedule, "run_failed_3"),
      failedAt: start + 1_000,
    },
  ]);

  expect(results.map((each) => each.found)).toEqual([
    ["investigate"],
    ["in-hand"],
    ["investigate"],
  ]);
  expect(results.map((each) => each.passed)).toEqual([1, 0, 1]);
  expect(after.failures).toEqual([]);
});

test("a failure with no repository is held for the coordinator, never sent to an investigator, and a repeat is added to it", async () => {
  const timedOut = "Timed out after 30 minutes";

  const { results, after } = await heals([
    { payload: failure(timedOut, schedule), repo: null },
    { payload: failure(timedOut, schedule, "run_failed_2"), repo: null },
  ]);

  expect(results).toEqual([
    { found: ["investigate"], outcome: "held", passed: 0, held: 1 },
    { found: ["attach"], outcome: "nothing", passed: 0, held: 0 },
  ]);

  expect(after.failures).toHaveLength(1);
  expect(after.failures[0]?.title).toContain("no repository");
  expect(after.failures[0]?.summary).toContain("run_failed_2");
});

test("a no-repository failure that was held and then dismissed puts older runs in hand, worded as held, not as sent to an investigator", async () => {
  const timedOut = "Timed out after 30 minutes";

  const { results, summaries } = await heals([
    { payload: failure(timedOut, schedule), repo: null },
    {
      payload: failure(timedOut, schedule, "run_failed_2"),
      repo: null,
      dismisses: true,
      failedAt: start - 30_000,
    },
  ]);

  expect(results.map((each) => each.found)).toEqual([
    ["investigate"],
    ["in-hand"],
  ]);

  expect(summaries[1]).toContain("held for you with no repository");
  expect(summaries[1]).not.toContain("an investigator already has it");
});

test("runs claimed together for one failure send one investigator: the one that acts second finds it taken", async () => {
  const timedOut = "Timed out after 30 minutes";

  const { results, summaries } = await heals([
    { payload: failure(timedOut, schedule) },
    { payload: failure(timedOut, schedule, "run_failed_2"), together: true },
  ]);

  expect(results.map((each) => each.found)).toEqual([
    ["investigate"],
    ["investigate"],
  ]);

  expect(results.map((each) => each.passed)).toEqual([1, 0]);
  expect(summaries[1]).toContain("an investigator already has it");
});

test("a no-repository failure claimed twice together is held once and the other attaches", async () => {
  const timedOut = "Timed out after 30 minutes";

  const { results, after } = await heals([
    { payload: failure(timedOut, schedule), repo: null },
    {
      payload: failure(timedOut, schedule, "run_failed_2"),
      repo: null,
      together: true,
    },
  ]);

  expect(results.map((each) => each.held)).toEqual([1, 0]);
  expect(after.failures).toHaveLength(1);
  expect(after.failures[0]?.summary).toContain("run_failed_2");
});

test("a rate limit after its retry waits for the next firing, holding nothing, and is held only once it outlasts GitHub's window", async () => {
  const limited =
    "shepherd: GitHub: API rate limit already exceeded for user ID 28114703.";

  const firing = (due: string) =>
    Fired.cases.Schedule.make({
      cron: "5 * * * *",
      due: DateTime.makeUnsafe(due),
    });

  const [one, two, three] = [
    firing("2026-12-21T13:05:00.000Z"),
    firing("2026-12-21T14:05:00.000Z"),
    firing("2026-12-21T15:05:00.000Z"),
  ] as const;

  const minute = 60_000;

  const { results, summaries, after } = await heals(
    (
      [
        [one, -125],
        [one, -119],
        [two, -65],
        [two, -63],
        [three, -5],
        [three, 0],
      ] as const
    ).map(([fired, minutes], index) => ({
      payload: failure(limited, fired, `run_failed_${index}`),
      repo: null,
      failedAt: start + minutes * minute,
    })),
  );

  expect(results.map((each) => each.found)).toEqual([
    ["retry"],
    ["wait"],
    ["retry"],
    ["wait"],
    ["retry"],
    ["investigate"],
  ]);

  expect(results.map((each) => each.held)).toEqual([0, 0, 0, 0, 0, 1]);
  expect(summaries[3]).toContain("waits for its next firing");
  expect(after.failures).toHaveLength(1);
});

const rateLimited =
  "shepherd: GitHub: API rate limit already exceeded for user ID 28114703.";

const minute = 60_000;
const hour = 60 * minute;

/** One scheduled firing every `every`, each failing on a rate limit and again on its retry six minutes later; a clean run of the automation at `cleanAt` minutes, before the failures after it. */
const limitedEvery = (every: number, cleanAt?: number) =>
  [0, 1, 2].flatMap((firing) => {
    const due = start + (firing - 2) * every;

    const fired = Fired.cases.Schedule.make({
      cron: "5 * * * *",
      due: DateTime.makeUnsafe(due),
    });

    return [0, 6 * minute].map((after, attempt) => {
      const failedAt = due + after;

      return {
        payload: encodeFailed({
          run: RunId.make(`run_failed_${firing}_${attempt}`),
          automation: AutomationId.make("releases"),
          title: "Releases",
          coordinator: CoordinatorId.make("upkeep"),
          summary: rateLimited,
          fired,
          ...(cleanAt !== undefined &&
            start + cleanAt < failedAt && {
              cleanAt: DateTime.makeUnsafe(start + cleanAt),
            }),
        }),
        repo: null,
        failedAt,
      } satisfies Round;
    });
  });

for (const [cadence, every] of [
  ["every 2 hours", 2 * hour],
  ["daily", 24 * hour],
] as const)
  test(`a rate limit on an automation firing ${cadence} is held once it has stopped three firings in a row`, async () => {
    const { results, after } = await heals(limitedEvery(every));

    expect(results.map((each) => each.found)).toEqual([
      ["retry"],
      ["wait"],
      ["retry"],
      ["wait"],
      ["retry"],
      ["investigate"],
    ]);

    expect(after.failures).toHaveLength(1);
  });

test("a clean run between a slow schedule's rate-limited firings ends the streak, so it keeps waiting", async () => {
  // Clean between the second and third firings, a day apart
  const { results, summaries, after } = await heals(
    limitedEvery(24 * hour, -12 * 60),
  );

  expect(results.map((each) => each.found)).toEqual([
    ["retry"],
    ["wait"],
    ["retry"],
    ["wait"],
    ["retry"],
    ["wait"],
  ]);

  expect(summaries[5]).toContain("(1 rate-limited firing in a row)");
  expect(after.failures).toEqual([]);
});

const byHand = (index: number, minutes: number, together = false): Round => ({
  payload: failure(
    rateLimited,
    Fired.cases.ByHand.make({ by: "dashboard" }),
    `run_by_hand_${index}`,
  ),
  repo: null,
  failedAt: start + minutes * minute,
  together,
});

test("repeated by-hand runs on a rate limit are each a firing, so they're held once they outlast GitHub's window", async () => {
  const { results, after } = await heals([
    byHand(0, -80),
    byHand(1, -40),
    byHand(2, 0),
  ]);

  expect(results.map((each) => each.found)).toEqual([
    ["wait"],
    ["wait"],
    ["investigate"],
  ]);

  expect(after.failures).toHaveLength(1);
});

test("two rate-limited firings claimed together both count: the one that acts second merges the other's and finds the limit persists", async () => {
  const { results, after } = await heals([
    byHand(0, -80),
    byHand(1, -40),
    byHand(2, 0, true),
  ]);

  // Each checked against the first firing alone, so both say wait
  expect(results.map((each) => each.found)).toEqual([
    ["wait"],
    ["wait"],
    ["wait"],
  ]);

  expect(results.map((each) => each.held)).toEqual([0, 0, 1]);
  expect(after.failures).toHaveLength(1);
});

test("a heal's own firing finds nothing to heal, so a heal never triggers a heal", async () => {
  const { results, after } = await heals([
    { payload: failure(lost, healFired) },
    { payload: failure(noToken, healFired) },
  ]);

  expect(results.map((each) => each.found)).toEqual([[], []]);
  expect(after).toEqual({ woken: [], queued: [], parks: [], failures: [] });
});

test("under hold nothing is retried, parked or held", async () => {
  const { results, after } = await heals([
    { payload: failure(lost, schedule), hold: true },
    { payload: failure(noToken, schedule), hold: true },
  ]);

  expect(results.map((each) => each.outcome)).toEqual(["nothing", "nothing"]);
  expect(after).toEqual({ woken: [], queued: [], parks: [], failures: [] });
});
