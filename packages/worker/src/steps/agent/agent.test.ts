/**
 * The `agent` step against a stand-in AgentRun that records what it's asked:
 * every finding goes to exactly one request, requests split by repository,
 * branch and (when the step names prompts) kind, a repository means a
 * checkout and none a scratch folder, only `change` edits, a rewrite forces
 * its push, and the outcome joins as failed, held, done, then nothing.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug, SessionId } from "@upkeep/api/ids";
import {
  StepCall,
  StepFailed,
  type Finding,
  type StepContext,
  type StepOutcome,
} from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { CurrentRun, type Current } from "../../runtime/Steps.ts";
import {
  AgentRun,
  type AgentRequest,
  type AgentResult,
} from "../../agents/run/AgentRun.ts";
import { check, groupFindings, join, refOf, rewrites, step } from "./index.ts";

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

  return Effect.runPromise(
    step
      .act(findings, call, contextOf(current))
      .pipe(
        Effect.provide(stub),
        Effect.provideService(CurrentRun, current),
        Effect.result,
      ),
  ).then((result) => ({
    stepFailed: Result.isFailure(result),
    outcome: Option.getOrUndefined(Result.getSuccess(result))?.outcome,
    requests,
  }));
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
