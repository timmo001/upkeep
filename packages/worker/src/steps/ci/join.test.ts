/**
 * Joining one commit's investigation: the `ci` step's real `check` and `act`
 * for two runs queued and claimed through the real Runs, with the
 * investigator's session started and told through the real Sessions.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the definition is spelt as plain data and decoded through the real schema by definitionOf */
import { expect, test } from "bun:test";
import { AutomationId, MachineId, RunId } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import type { Finding, StepContext } from "@upkeep/api/steps";
import { definitionOf, github } from "@upkeep/server/runs/fixtures";
import { Fixture as RunsFixture } from "@upkeep/server/runs/testing";
import { Fixture as SessionsFixture } from "@upkeep/server/sessions/testing";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { CurrentRun } from "../../runtime/Steps.ts";
import { act, check } from "./index.ts";
import { lookAgain } from "./investigation.ts";
import {
  automation,
  context,
  input,
  layer,
  newFake,
  repo,
  run,
  shaOf,
  workflow,
  type Fake,
  type FakeRun,
} from "./testing.ts";

const sha = shaOf(0);

const other = "Browser tests";

const machine = MachineId.make("worker-a");

const failure: FakeRun = {
  status: "completed",
  conclusion: "failure",
  limited: false,
};

const going: FakeRun = {
  status: "in_progress",
  conclusion: null,
  limited: false,
};

/** `CI` failed on the head while the other workflow still runs. */
const firstFailed = () => {
  const fake = newFake();

  fake.runs.set(sha, { ...failure });
  fake.others.set(sha, new Map([[other, { ...going }]]));

  return fake;
};

const otherFailed = (fake: Fake) =>
  fake.others.set(sha, new Map([[other, { ...failure }]]));

const scenario = <A, E>(
  fake: Fake,
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof layer>>>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* SessionsFixture;
      const runs = yield* RunsFixture;

      yield* sessions.connect(machine);
      yield* runs.connect(machine);
      yield* runs.put(
        definitionOf({
          id: automation,
          coalesce: "head-sha",
          triggers: [{ _tag: "GitHub", event: "workflow_run" }],
          steps: [{ _tag: "ci" }],
        }),
      );

      return yield* body;
    }).pipe(Effect.provide(layer(fake))),
  );

/** The workflow's completion fires, and the run it queued is claimed. */
const fire = Effect.fnUntraced(function* (name: string) {
  const runs = yield* Runs;

  const queued = yield* runs.queue({
    automation: AutomationId.make(automation),
    fired: github({
      delivery: name,
      event: "workflow_run",
      repo,
      sha,
      workflow: name,
    }),
  });

  yield* runs.claim({ machine, lanes: 4 });

  return { decision: queued.decision._tag, run: queued.run?.id };
});

/** The run's `ci` step, `check` then `act`. */
const ci = (id: RunId) =>
  Effect.gen(function* () {
    const step: StepContext = Object.assign({}, context(1), { run: id });
    const findings = yield* check(input(sha), step);

    return yield* act(findings, input(sha), step);
  }).pipe(Effect.provideService(CurrentRun, run(1)));

const investigator = (id: RunId) =>
  Effect.gen(function* () {
    const sessions = yield* Sessions;

    return yield* sessions.start({
      title: "CI",
      role: "investigator",
      why: "CI",
      prompt: "Find why it failed",
      run: id,
      machine,
      runner: "headless",
      directory: "/nowhere",
    });
  });

const finish = (id: RunId) =>
  Effect.gen(function* () {
    const runs = yield* Runs;

    yield* runs.finish({
      run: id,
      machine,
      key: `finish:${id}`,
      result: "done",
      summary: "",
      steps: [],
      outputs: [],
      agent: true,
    });
  });

const told = Effect.gen(function* () {
  const fixture = yield* SessionsFixture;

  return (yield* fixture.delivered).map((each) => each.message);
});

const workflowsOf = (findings: ReadonlyArray<Finding>) =>
  findings.map((finding) => finding.key.split(":")[2]);

const claimed = (id: RunId | undefined) =>
  id === undefined ? Effect.die("No run was queued") : Effect.succeed(id);

test("two failures on one commit, seconds apart, give one investigation that knows both", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();

      fake.checking = Deferred.succeed(checking, undefined).pipe(
        Effect.andThen(Deferred.await(checked)),
      );

      const first = yield* claimed((yield* fire(workflow)).run);
      const investigating = yield* Effect.forkChild(ci(first));

      yield* Deferred.await(checking);
      otherFailed(fake);

      const next = yield* fire(other);
      const joined = yield* ci(yield* claimed(next.run));

      yield* Deferred.succeed(checked, undefined);

      return {
        next: next.decision,
        joined,
        first: yield* Fiber.join(investigating),
      };
    }),
  );

  // The first run had started, so the second firing is a run of its own
  expect(result.next).toBe("Queued");
  expect(result.joined.findings).toEqual([]);
  expect(workflowsOf(result.first.findings)).toEqual([workflow, other]);
  expect(fake.counters.localRuns).toBe(1);
});

test("a failure after the agent has started is told to it, and starts no other", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const first = yield* claimed((yield* fire(workflow)).run);
      const found = yield* ci(first);

      yield* investigator(first);
      otherFailed(fake);

      const joined = yield* ci(yield* claimed((yield* fire(other)).run));

      return { found, joined, told: yield* told };
    }),
  );

  expect(workflowsOf(result.found.findings)).toEqual([workflow]);
  expect(result.joined.findings).toEqual([]);
  expect(result.told).toHaveLength(1);
  expect(result.told[0]).toContain(other);
  expect(result.told[0]).toContain("error TS2322");
  expect(fake.counters.localRuns).toBe(1);
});

test("a run waits for the agent of the run it joins to start", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const first = yield* claimed((yield* fire(workflow)).run);

      yield* ci(first);
      otherFailed(fake);

      const second = yield* claimed((yield* fire(other)).run);
      const joining = yield* Effect.forkChild(ci(second));

      yield* TestClock.adjust(lookAgain);
      yield* investigator(first);
      yield* TestClock.adjust(lookAgain);

      return { joined: yield* Fiber.join(joining), told: yield* told };
    }),
  );

  expect(result.joined.findings).toEqual([]);
  expect(result.told).toHaveLength(1);
});

test("a review that still waits keeps the investigation open after its run ends", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const held = yield* Held;
      const first = yield* claimed((yield* fire(workflow)).run);

      yield* ci(first);

      const session = yield* investigator(first);

      yield* held.hold({
        kind: "review",
        coordinator: context(1).coordinator,
        title: "Fix CI",
        summary: "A fix to review",
        choices: [{ id: "approve", label: "Approve" }],
        about: { run: first, session: session.id, repo },
      });
      yield* finish(first);
      otherFailed(fake);

      const joined = yield* ci(yield* claimed((yield* fire(other)).run));

      return { joined, told: yield* told };
    }),
  );

  expect(result.joined.findings).toEqual([]);
  expect(result.told).toHaveLength(1);
  expect(result.told[0]).toContain("still waiting for the user");
});

test("a failure after the investigation finished starts a new one", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const first = yield* claimed((yield* fire(workflow)).run);

      yield* ci(first);
      yield* investigator(first);
      yield* finish(first);
      otherFailed(fake);

      const next = yield* ci(yield* claimed((yield* fire(other)).run));

      return { next, told: yield* told };
    }),
  );

  expect(workflowsOf(result.next.findings)).toEqual([other]);
  expect(result.told).toEqual([]);
});
