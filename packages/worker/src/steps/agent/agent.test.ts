/**
 * The `agent` step against a stand-in AgentRun that records what it's asked:
 * every finding goes to exactly one request, requests split by repository,
 * branch and (when the step names prompts) kind, a repository means a
 * checkout and none a scratch folder, only `change` edits, a rewrite forces
 * its push, and the outcome joins as failed, held, done, then nothing. A change
 * whose earlier review still waits starts no agent; the rest of the findings do.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Service as Held } from "@upkeep/api/held/Service";
import { Trigger } from "@upkeep/api/automations/Schema";
import { AutomationId, RepoSlug, SessionId } from "@upkeep/api/ids";
import { Fired } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  StepCall,
  StepFailed,
  type Finding,
  type StepContext,
  type StepOutcome,
} from "@upkeep/api/steps";
import { definition } from "@upkeep/server/github/testing";
import { Fixture, layer as runsLayer } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { CurrentRun, type Current } from "../../runtime/Steps.ts";
import {
  AgentRun,
  type AgentRequest,
  type AgentResult,
} from "../../agents/run/AgentRun.ts";
import { repositoryGone } from "../../agents/run/Workspace.ts";
import {
  check,
  groupFindings,
  join,
  refOf,
  rewrites,
  step,
  subjectOf,
} from "./index.ts";

const repo = Schema.decodeUnknownSync(RepoSlug);

const repos = gen.constantFrom(undefined, "acme/a", "acme/b");
const refs = gen.constantFrom(undefined, "main", "feat/x");
const kinds = gen.constantFrom(undefined, "pins", "sources");

const finding = gen
  .tuple(gen.int({ min: 0, max: 9_999 }), repos, refs, kinds, gen.bool())
  .map(([n, where, ref, kind, rewrite]): Finding => ({
    key: `f-${n}`,
    summary: `finding ${n}`,
    ...(where !== undefined && { repo: repo(where) }),
    ...(kind !== undefined && { kind }),
    data: {
      ...(ref !== undefined && { ref }),
      ...(rewrite && { rewrite: true }),
    },
  }));

const input = (
  output: "findings" | "change",
  prompts?: Record<string, string>,
) =>
  StepCall.cases.agent.make({
    role: "builder",
    prompt: "Do it",
    ...(prompts !== undefined && { prompts }),
    output,
    timeBox: 12,
  });

const outcomeOf = (outcome: StepOutcome["outcome"]): StepOutcome => ({
  outcome,
  summary: outcome,
  findings: [],
  outputs: [],
  agent: true,
});

const contextOf = (current: Current): StepContext => ({
  run: current.run.id,
  automation: current.automation,
  coordinator: current.coordinator,
  machine: current.machine,
  bindings: {},
  hold: false,
});

const run = (
  findings: ReadonlyArray<Finding>,
  call: ReturnType<typeof input>,
  reply: (request: AgentRequest) => Effect.Effect<AgentResult, StepFailed>,
  /**
   * A review item an earlier run left, about this subject and repository:
   * open, or answered with its settle run still open (`settling`) or ended.
   */
  open?: {
    readonly subject: string;
    readonly repo: string;
    readonly answered?: "settling" | "settled";
  },
) => {
  const requests: Array<AgentRequest> = [];

  const stub = Layer.succeed(
    AgentRun,
    AgentRun.of({
      run: (request) => {
        requests.push(request);

        return reply(request);
      },
    }),
  );

  const current = makeCurrent(
    claimedRun({ id: "run_1", leaseUntil: 0 }),
    "agent",
  );

  const context = contextOf(current);

  const held = Effect.gen(function* () {
    if (open === undefined) return undefined;

    const service = yield* Held;

    const item = yield* service.hold({
      kind: "review",
      coordinator: context.coordinator,
      title: "Review: an earlier change",
      summary: "",
      choices: [{ id: "approve", label: "Approve" }],
      about: { subject: open.subject, repo: repo(open.repo) },
    });

    if (open.answered === undefined) return item.id;

    yield* service.answer({ held: item.id, choice: "approve", from: "cli" });

    if (open.answered === "settling") {
      const fixture = yield* Fixture;
      const runs = yield* Runs;

      yield* fixture.put(
        definition(
          "review-settle",
          [Trigger.cases.Upkeep.make({ event: "review.answered" })],
          [StepCall.cases["review-settle"].make({})],
        ),
      );

      yield* runs.queue({
        automation: AutomationId.make("review-settle"),
        fired: Fired.cases.Upkeep.make({
          event: "review.answered",
          repo: repo(open.repo),
          payload: { held: item.id, choice: "approve" },
        }),
      });
    }

    return item.id;
  });

  return Effect.runPromise(
    held.pipe(
      Effect.flatMap((waiting) =>
        step
          .act(findings, call, context)
          .pipe(Effect.map((outcome) => ({ outcome, waiting }))),
      ),
      Effect.provide(Layer.mergeAll(stub, runsLayer())),
      Effect.provideService(CurrentRun, current),
      Effect.result,
    ),
  ).then((result) => {
    const success = Option.getOrUndefined(Result.getSuccess(result));

    return {
      stepFailed: Result.isFailure(result),
      outcome: success?.outcome.outcome,
      summary: success?.outcome.summary,
      agent: success?.outcome.agent,
      waiting: success?.waiting,
      requests,
    };
  });
};

const ok = (request: AgentRequest) =>
  Effect.succeed<AgentResult>({
    outcome: outcomeOf("done"),
    text: "",
    session: SessionId.make(request.key),
  });

propTest(
  "every finding goes to one request, and a request holds one repository and branch",
  { maxRuns: 100 },
  property(
    gen.array(finding, { maxLength: 8 }),
    gen.bool(),
    async (findings, split) => {
      const call = input(
        "change",
        split ? { pins: "Pins", sources: "Sources" } : undefined,
      );

      const { stepFailed, requests } = await run(findings, call, ok);

      expect(stepFailed).toBe(false);
      expect(
        requests
          .flatMap((each) => each.findings.map((one) => one.key))
          .toSorted(),
      ).toEqual(findings.map((one) => one.key).toSorted());

      for (const request of requests) {
        const first = request.findings[0];

        for (const one of request.findings) {
          expect(one.repo).toBe(first?.repo);
          expect(refOf(one)).toBe(
            first === undefined ? undefined : refOf(first),
          );

          if (split) expect(one.kind).toBe(first?.kind);
        }

        expect(request.workspace).toBe(
          request.repo === undefined ? "scratch" : "checkout",
        );
        expect(request.edits).toBe(true);
        expect(request.minutes).toBe(12);
        expect(request.force).toBe(request.findings.some(rewrites));
      }

      expect(new Set(requests.map((each) => each.key)).size).toBe(
        requests.length,
      );
      expect(groupFindings(findings, undefined, split)).toHaveLength(
        requests.length,
      );
    },
  ),
);

test("a rebase's request names the branch it goes onto, and nothing else does", async () => {
  const make = (key: string, data: NonNullable<Finding["data"]>): Finding => ({
    key,
    summary: key,
    repo: repo("acme/a"),
    data,
  });

  const rebase = await run(
    [make("f-1", { ref: "follower", rewrite: true, parent: "main" })],
    input("change"),
    ok,
  );

  expect(rebase.requests.map((each) => each.onto)).toEqual(["main"]);

  const others = await run(
    [
      make("f-2", { ref: "follower", parent: "main" }),
      make("f-3", { ref: "other", rewrite: true }),
    ],
    input("change"),
    ok,
  );

  expect(others.requests.map((each) => each.onto)).toEqual([
    undefined,
    undefined,
  ]);
});

propTest(
  "the outcome is failed if any group failed, else held, else done, else nothing",
  property(
    gen.array(gen.constantFrom("nothing", "done", "held", "failed"), {
      maxLength: 5,
    }),
    (all) => {
      const outcomes = all.map(outcomeOf);
      const best = join(outcomes);

      for (const rank of ["failed", "held", "done"] as const) {
        if (all.includes(rank)) {
          expect(best).toBe(rank);

          return;
        }
      }

      expect(best).toBe("nothing");
    },
  ),
);

test("only change edits, a prompt per kind is used, and a permanent failure fails only its group", async () => {
  const findings: ReadonlyArray<Finding> = [
    { key: "a", summary: "a", kind: "pins", repo: repo("acme/a") },
    { key: "b", summary: "b", kind: "sources", repo: repo("acme/a") },
  ];

  const { stepFailed, outcome, requests } = await run(
    findings,
    input("findings", { pins: "Pins prompt" }),
    (request) =>
      request.prompt === "Pins prompt"
        ? Effect.fail(
            new StepFailed({ step: "agent", message: "no", transient: false }),
          )
        : ok(request),
  );

  expect(requests.map((each) => each.prompt)).toEqual(["Pins prompt", "Do it"]);
  expect(requests.every((each) => !each.edits)).toBe(true);
  expect(stepFailed).toBe(false);
  expect(outcome).toBe("failed");
});

test("a group whose repository is gone runs again in a scratch folder and is told so, the others as usual", async () => {
  const findings: ReadonlyArray<Finding> = [
    { key: "a", summary: "a", repo: repo("acme/a") },
    { key: "b", summary: "b", repo: repo("acme/b") },
  ];

  const { stepFailed, outcome, requests } = await run(
    findings,
    input("findings"),
    (request) =>
      request.repo === "acme/a" && request.workspace === "checkout"
        ? Effect.fail(
            new StepFailed({
              step: "agent",
              message: `${repositoryGone}: acme/a`,
              transient: false,
            }),
          )
        : ok(request),
  );

  expect(requests.map((each) => [each.repo, each.workspace])).toEqual([
    [repo("acme/a"), "checkout"],
    [repo("acme/a"), "scratch"],
    [repo("acme/b"), "checkout"],
  ]);
  expect(requests[1]?.prompt).toContain("acme/a no longer exists on GitHub");
  expect(requests[1]?.findings).toEqual(findings.slice(0, 1));
  expect(stepFailed).toBe(false);
  expect(outcome).toBe("done");
});

test("findings with no repository of their own get one agent, whose report takes the id they name", async () => {
  const report = "daily-summary:2026-12-21";

  const { requests } = await run(
    ["acme/a", "acme/b"].map((name): Finding => ({
      key: name,
      summary: name,
      data: { repo: name, reportId: report },
    })),
    input("findings"),
    ok,
  );

  expect(requests.map((each) => [each.workspace, each.reportId])).toEqual([
    ["scratch", report],
  ]);
});

test("a transient failure fails the whole step", async () => {
  const { stepFailed } = await run(
    [{ key: "a", summary: "a" }],
    input("findings"),
    () =>
      Effect.fail(
        new StepFailed({ step: "agent", message: "later", transient: true }),
      ),
  );

  expect(stepFailed).toBe(true);
});

test("a change waits on its open review: that group starts no agent, the others do, and a stable subject goes with every request", async () => {
  const findings: ReadonlyArray<Finding> = [
    { key: "a", summary: "a", repo: repo("acme/a") },
    { key: "b", summary: "b", repo: repo("acme/b") },
  ];

  const subjectA = subjectOf("noop-automation", 0, {
    repo: repo("acme/a"),
    findings: [],
  });

  const waiting = await run(findings, input("change"), ok, {
    subject: subjectA,
    repo: "acme/a",
  });

  expect(waiting.requests.map((each) => each.repo)).toEqual([repo("acme/b")]);
  expect(waiting.requests.map((each) => each.subject)).toEqual([
    subjectOf("noop-automation", 0, { repo: repo("acme/b"), findings: [] }),
  ]);
  expect(waiting.summary).toContain(
    `Waiting on open review ${waiting.waiting}`,
  );

  const alone = await run(findings.slice(0, 1), input("change"), ok, {
    subject: subjectA,
    repo: "acme/a",
  });

  expect(alone.requests).toEqual([]);
  expect(alone.outcome).toBe("nothing");
  expect(alone.agent).toBe(false);

  const free = await run(findings, input("change"), ok);

  expect(free.requests.map((each) => each.subject)).toEqual([
    subjectA,
    subjectOf("noop-automation", 0, { repo: repo("acme/b"), findings: [] }),
  ]);
  expect(free.agent).toBe(true);

  const reading = await run(findings, input("findings"), ok, {
    subject: subjectA,
    repo: "acme/a",
  });

  expect(reading.requests).toHaveLength(2);
});

test("a change also waits on an answered review until its settle run has ended, not after", async () => {
  const findings: ReadonlyArray<Finding> = [
    { key: "a", summary: "a", repo: repo("acme/a") },
  ];

  const subject = subjectOf("noop-automation", 0, {
    repo: repo("acme/a"),
    findings: [],
  });

  const settling = await run(findings, input("change"), ok, {
    subject,
    repo: "acme/a",
    answered: "settling",
  });

  expect(settling.requests).toEqual([]);
  expect(settling.outcome).toBe("nothing");
  expect(settling.agent).toBe(false);
  expect(settling.summary).toContain(
    `Waiting on review ${settling.waiting} to settle`,
  );

  const settled = await run(findings, input("change"), ok, {
    subject,
    repo: "acme/a",
    answered: "settled",
  });

  expect(settled.requests.map((each) => each.repo)).toEqual([repo("acme/a")]);
  expect(settled.agent).toBe(true);
});

test("check passes on the previous step's findings, none meaning no agent", async () => {
  const previous: ReadonlyArray<Finding> = [{ key: "a", summary: "a" }];

  const checked = (findings: ReadonlyArray<Finding>) => {
    const current = makeCurrent(
      claimedRun({ id: "run_1", leaseUntil: 0 }),
      "agent",
      findings,
    );

    return Effect.runPromise(
      check(input("findings"), contextOf(current)).pipe(
        Effect.provideService(CurrentRun, current),
      ),
    );
  };

  expect(await checked(previous)).toEqual(previous);
  expect(await checked([])).toEqual([]);
});
