/**
 * Joining one commit's investigation, and waking whoever made the commit
 * instead: the `ci` step's real `check` and `act` for runs queued and claimed
 * through the real Runs, with sessions started and told through the real
 * Sessions.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the definition is spelt as plain data and decoded through the real schema by definitionOf */
import { expect, test } from "bun:test";
import { Service as Checks } from "@upkeep/api/checks/Service";
import { Ran } from "@upkeep/api/checks/Schema";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RunId,
  type SessionId,
} from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { SessionEnded, type Role } from "@upkeep/api/sessions/Schema";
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

/** A session of its own, with no run. */
const session = Effect.fnUntraced(function* (
  title: string,
  role: Role,
  on: MachineId = machine,
) {
  const sessions = yield* Sessions;

  return (yield* sessions.start({
    title,
    role,
    why: "work",
    prompt: "Build it",
    machine: on,
    runner: "headless",
    directory: "/nowhere",
  })).id;
});

/** A session that recorded a check on the commit. */
const checked = Effect.fnUntraced(function* (
  title: string,
  role: Role,
  on: MachineId = machine,
) {
  const checks = yield* Checks;
  const id = yield* session(title, role, on);

  // A later session is a newer one
  yield* TestClock.adjust("1 minute");
  yield* checks.start({
    key: `check:${id}`,
    repo,
    commit: sha,
    name: "mise run check",
    kind: "suite",
    speed: "full",
    inputs: "inputs",
    ran: Ran.cases.Session.make({ session: id }),
  });

  return id;
});

/** Puts the repository in the upkeep coordinator's remit, with a session. */
const claimRepo = Effect.fnUntraced(function* (on: MachineId = machine) {
  const coordinators = yield* Coordinators;
  const coordinator = CoordinatorId.make("upkeep");

  yield* coordinators.update({
    coordinator,
    remit: {
      repos: [repo],
      ownerGlobs: [],
      paths: [],
      machines: [],
      topics: [],
    },
  });

  const id = yield* session("Upkeep", "coordinator", on);

  yield* coordinators.attachSession({ coordinator, session: id });

  return id;
});

/** What was sent about a failed commit, and to whom. */
const wakes = Effect.gen(function* () {
  const fixture = yield* SessionsFixture;

  return (yield* fixture.delivered).filter((each) =>
    each.message.startsWith("CI failed on"),
  );
});

const logged = Effect.gen(function* () {
  const log = yield* Log;

  return (yield* log.read({ kinds: ["run"], limit: 50 })).entries.map(
    (entry) => entry.text,
  );
});

/** Runs `effect` with Sessions' `wake` replaced. */
const waking =
  (
    wake: (
      real: (typeof Sessions.Service)["wake"],
    ) => (typeof Sessions.Service)["wake"],
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const sessions = yield* Sessions;

      return yield* effect.pipe(
        Effect.provideService(
          Sessions,
          Object.assign({}, sessions, { wake: wake(sessions.wake) }),
        ),
      );
    });

const at = `${repo}@${sha.slice(0, 7)}`;

test("the newest live agent that recorded a check is woken, not a reviewer, once for both workflows, and no investigator starts", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      yield* claimRepo();
      yield* checked("Older", "builder");

      const builder = yield* checked("Widgets", "builder");

      yield* checked("Review", "reviewer");

      const found = yield* ci(yield* claimed((yield* fire(workflow)).run));

      otherFailed(fake);

      const next = yield* ci(yield* claimed((yield* fire(other)).run));

      return {
        builder,
        found,
        next,
        wakes: yield* wakes,
        logged: yield* logged,
      };
    }),
  );

  expect(result.found.findings).toEqual([]);
  expect(result.next.findings).toEqual([]);
  expect(result.wakes.map((each) => each.session)).toEqual([result.builder]);

  const message = result.wakes[0]?.message ?? "";

  expect(message).toContain("a commit you recorded a check on");
  expect(message).toContain(
    `${workflow}: https://github.com/${repo}/actions/runs/1`,
  );
  expect(message).toContain("<outside-text>");
  expect(message).toContain("error TS2322");
  expect(message).toContain(`Still running on this commit: ${other}.`);
  expect(message).toContain("No second wake");
  expect(result.logged).toContain(
    `Woke the agent Widgets (${result.builder}) about ${workflow} failing on ${at}`,
  );
  expect(result.logged).toContain(
    `${other} also failed on ${at}, which already woke the agent Widgets (${result.builder}); no second wake`,
  );
  expect(fake.counters.localRuns).toBe(0);
});

test("two runs at the same time make one wake", async () => {
  const fake = firstFailed();

  otherFailed(fake);

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      yield* checked("Widgets", "builder");

      const first = yield* claimed((yield* fire(workflow)).run);

      // Claimed, so the second firing is a run of its own
      const second = yield* claimed((yield* fire(other)).run);

      const both = yield* Effect.all([ci(first), ci(second)], {
        concurrency: "unbounded",
      });

      return { both, wakes: yield* wakes };
    }),
  );

  expect(result.both.flatMap((each) => each.findings)).toEqual([]);
  expect(result.wakes).toHaveLength(1);
  expect(result.wakes[0]?.message).toContain(other);
  expect(fake.counters.localRuns).toBe(0);
});

test("the coordinator is woken once the agent has ended", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const coordinator = yield* claimRepo();
      const builder = yield* checked("Widgets", "builder");

      yield* sessions.end({ session: builder });

      const found = yield* ci(yield* claimed((yield* fire(workflow)).run));

      return { coordinator, found, wakes: yield* wakes };
    }),
  );

  expect(result.found.findings).toEqual([]);
  expect(result.wakes.map((each) => each.session)).toEqual([
    result.coordinator,
  ]);
  expect(result.wakes[0]?.message).toContain("a repository you coordinate");
  expect(fake.counters.localRuns).toBe(0);
});

test.each([
  {
    who: "a bot",
    message: "Bump the widgets",
    author: { login: "renovate[bot]", type: "Bot" },
  },
  {
    who: "a run",
    message: "Fix the widgets\n\nUpkeep-Run: run_9",
    author: { login: "ann", type: "User" },
  },
  {
    who: "a run's agent",
    message:
      "Fix the widgets\n\nCo-authored-by: upkeep[bot] <1+upkeep[bot]@users.noreply.github.com>",
    author: { login: "ann", type: "User" },
  },
])("a commit by $who keeps the investigator", async ({ message, author }) => {
  const fake = firstFailed();

  fake.commit = { message, author };

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      yield* claimRepo();
      yield* checked("Widgets", "builder");

      const found = yield* ci(yield* claimed((yield* fire(workflow)).run));

      return { found, wakes: yield* wakes };
    }),
  );

  expect(workflowsOf(result.found.findings)).toEqual([workflow]);
  expect(result.wakes).toEqual([]);
  expect(fake.counters.localRuns).toBe(1);
});

test("a wake that can't be delivered goes to the coordinator, then the investigator", async () => {
  const deaf = new Set<SessionId>();

  const refusing = waking(
    (real) => (input) =>
      deaf.has(input.session)
        ? Effect.fail(new SessionEnded({ session: input.session }))
        : real(input),
  );

  const attempt = (all: boolean) => {
    const fake = firstFailed();

    return scenario(
      fake,
      Effect.gen(function* () {
        const coordinator = yield* claimRepo();
        const builder = yield* checked("Widgets", "builder");

        deaf.add(builder);

        if (all) deaf.add(coordinator);

        const found = yield* ci(
          yield* claimed((yield* fire(workflow)).run),
        ).pipe(refusing);

        return {
          coordinator,
          found,
          wakes: yield* wakes,
          localRuns: fake.counters.localRuns,
        };
      }),
    );
  };

  const second = await attempt(false);

  expect(second.wakes.map((each) => each.session)).toEqual([
    second.coordinator,
  ]);
  expect(second.found.findings).toEqual([]);
  expect(second.localRuns).toBe(0);

  const last = await attempt(true);

  expect(last.wakes).toEqual([]);
  expect(workflowsOf(last.found.findings)).toEqual([workflow]);
  expect(last.localRuns).toBe(1);
});

test.each([
  { off: "the agent's machine", coordinatorOff: false },
  { off: "the agent's and the coordinator's machines", coordinatorOff: true },
])(
  "a session isn't woken with $off switched off",
  async ({ coordinatorOff }) => {
    const fake = firstFailed();
    const away = MachineId.make("desktop");
    const other = MachineId.make("laptop");

    const result = await scenario(
      fake,
      Effect.gen(function* () {
        const fixture = yield* SessionsFixture;

        yield* fixture.connect(away);
        yield* fixture.connect(other);

        const coordinator = yield* claimRepo(coordinatorOff ? other : machine);

        yield* checked("Widgets", "builder", away);
        yield* fixture.disconnect(away);

        if (coordinatorOff) yield* fixture.disconnect(other);

        const found = yield* ci(yield* claimed((yield* fire(workflow)).run));

        return { coordinator, found, wakes: yield* wakes };
      }),
    );

    // One stored for a machine that's off isn't delivered, so ask what was sent
    expect(result.wakes.map((each) => each.session)).toEqual(
      coordinatorOff ? [] : [result.coordinator],
    );
    expect(workflowsOf(result.found.findings)).toEqual(
      coordinatorOff ? [workflow] : [],
    );
    expect(fake.counters.localRuns).toBe(coordinatorOff ? 1 : 0);
  },
);

test("a machine that can't be asked about counts as switched off", async () => {
  const fake = firstFailed();
  const away = MachineId.make("desktop");

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const fixture = yield* SessionsFixture;
      const machines = yield* Machines;

      yield* fixture.connect(away);

      const coordinator = yield* claimRepo();

      yield* checked("Widgets", "builder", away);

      yield* ci(yield* claimed((yield* fire(workflow)).run)).pipe(
        Effect.provideService(
          Machines,
          Object.assign({}, machines, {
            get: (input: Parameters<typeof machines.get>[0]) =>
              input.machine === away
                ? Effect.die("no answer")
                : machines.get(input),
          }),
        ),
      );

      return { coordinator, wakes: yield* wakes };
    }),
  );

  expect(result.wakes.map((each) => each.session)).toEqual([
    result.coordinator,
  ]);
});

test("a run started again halfway through a wake sends it again unless the server had answered", async () => {
  const fake = firstFailed();

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();

      yield* checked("Widgets", "builder");

      const first = yield* claimed((yield* fire(workflow)).run);

      // Handed back after the wake went, before its answer came
      const halted = yield* Effect.forkChild(
        ci(first).pipe(
          waking(
            (real) => (input) =>
              real(input).pipe(
                Effect.andThen(Deferred.succeed(sent, undefined)),
                Effect.andThen(Effect.never),
              ),
          ),
        ),
      );

      yield* Deferred.await(sent);
      yield* Fiber.interrupt(halted);

      const again = yield* ci(first);
      const resent = (yield* wakes).length;

      // Answered this time, so another start sends nothing
      yield* ci(first);

      return { again, resent, wakes: yield* wakes };
    }),
  );

  expect(result.again.findings).toEqual([]);
  expect(result.resent).toBe(2);
  expect(result.wakes).toHaveLength(2);
  expect(fake.counters.localRuns).toBe(0);
});

test("a commit that fails again after going green wakes someone again, and not while another workflow of it still fails", async () => {
  const fake = firstFailed();
  const passed: FakeRun = { ...failure, conclusion: "success" };

  otherFailed(fake);

  const result = await scenario(
    fake,
    Effect.gen(function* () {
      yield* checked("Widgets", "builder");

      const first = yield* claimed((yield* fire(workflow)).run);

      const rerun = (outcome: FakeRun) =>
        Effect.sync(() => fake.runs.set(sha, { ...outcome })).pipe(
          Effect.andThen(ci(first)),
        );

      yield* ci(first);
      yield* rerun(passed);
      yield* rerun(failure);

      const whileRed = (yield* wakes).length;

      fake.others.set(sha, new Map([[other, { ...passed }]]));
      yield* rerun(passed);
      yield* rerun(failure);

      return { whileRed, wakes: yield* wakes };
    }),
  );

  expect(result.whileRed).toBe(1);
  expect(result.wakes).toHaveLength(2);
});
