/**
 * The `heal` step over the real Runs, Held, Log and StepState: a lost lease is
 * retried once and only once; a missing token parks the repository and holds
 * one failure however often it comes back; a failure the rules can't settle
 * goes to the investigator; and a heal's own firing, or a trial, does
 * nothing, so a heal never triggers a heal.
 */
import { expect, test } from "bun:test";
import { Service as Held } from "@upkeep/api/held/Service";
import { AutomationId, CoordinatorId, RepoSlug, RunId } from "@upkeep/api/ids";
import { FailedRun } from "@upkeep/api/runs/heal";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Trigger } from "@upkeep/api/automations/Schema";
import { Fired } from "@upkeep/api/runs/Schema";
import { StepCall, type StepContext } from "@upkeep/api/steps";
import { layer as heldLayer } from "@upkeep/server/held/testing";
import {
  Fixture,
  definitionOf,
  layer as runsLayer,
  start,
} from "@upkeep/server/runs/testing";
import { Effect, DateTime, Layer, ManagedRuntime, Schema } from "effect";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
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
}

/** Runs the step once for each failure in turn, in one heal run each, and says what each did and what's left. */
const heals = async (rounds: ReadonlyArray<Round>) => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      heldLayer(),
      stepStateLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(runsLayer()),
      ),
    ),
  );

  try {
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

    for (const [index, round] of rounds.entries()) {
      const hold = round.hold === true;

      const claimed = claimedRun({
        id: `run_heal_${index}`,
        automation: "heal",
        steps: [input],
        leaseUntil: start,
        hold,
      });

      const current = makeCurrent(claimed, "heal");

      const context: StepContext = {
        run: claimed.id,
        automation: claimed.automation,
        coordinator: claimed.coordinator,
        machine: current.machine,
        bindings: { repo, payload: round.payload },
        hold,
      };

      results.push(
        await runtime.runPromise(
          Effect.gen(function* () {
            const found = yield* step.check(input, context);
            const acted = yield* step.act(found, input, context);

            return {
              found: found.map((each) => String(each.kind)),
              outcome: acted.outcome,
              passed: acted.findings.length,
              held: acted.outputs.length,
            };
          }).pipe(Effect.provideService(CurrentRun, current)),
        ),
      );
    }

    const after = await runtime.runPromise(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const held = yield* Held;

        return {
          queued: (yield* runs.list({})).filter(
            (each) => each.automation === "releases",
          ),
          parks: (yield* runs.parks()).map((each) => each.repo),
          failures: yield* held.list({ kinds: ["failure"], states: ["open"] }),
        };
      }),
    );

    return { results, after };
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
  expect(after.failures[0]?.about.repo).toBe(repo);
  expect(after.queued).toEqual([]);
});

test("the same error from four automations of one coordinator holds one failure, the other three attach to it", async () => {
  const { results, after } = await heals(
    ["gh", "packages", "system", "clean"].map((stage, index) => ({
      payload: failure(
        `dot up ${stage} gave no result: exited with 127: sh: line 1: dot: command not found`,
        schedule,
        `run_failed_${index}`,
        `machine-xps-${stage}`,
      ),
    })),
  );

  expect(results.map((each) => each.held)).toEqual([1, 0, 0, 0]);
  expect(after.failures).toHaveLength(1);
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

test("a heal's own firing finds nothing to heal, so a heal never triggers a heal", async () => {
  const { results, after } = await heals([
    { payload: failure(lost, healFired) },
    { payload: failure(noToken, healFired) },
  ]);

  expect(results.map((each) => each.found)).toEqual([[], []]);
  expect(after).toEqual({ queued: [], parks: [], failures: [] });
});

test("under hold nothing is retried, parked or held", async () => {
  const { results, after } = await heals([
    { payload: failure(lost, schedule), hold: true },
    { payload: failure(noToken, schedule), hold: true },
  ]);

  expect(results.map((each) => each.outcome)).toEqual(["nothing", "nothing"]);
  expect(after).toEqual({ queued: [], parks: [], failures: [] });
});
