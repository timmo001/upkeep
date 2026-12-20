/**
 * Property tests of the `ci` step's decision: green runs never give a red
 * finding, a superseded commit never gives a finding, a rate-limited failure
 * is no finding, green gives one only for an open failure, and a failure
 * already reported at a commit isn't reported again.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  Decision,
  decide,
  failureLines,
  failureOf,
  latest,
  logTail,
  redOrLimited,
  type RunInfo,
  type Situation,
} from "./red.ts";

const sha = (digit: string) => digit.repeat(40);

const workflows = ["Build", "Lint", "Docs"] as const;

const run = (
  workflow: string,
  conclusion: string | null,
  extra: Partial<RunInfo> = {},
): RunInfo => ({
  id: 1,
  workflow,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  event: "push",
  branch: "main",
  attempt: 1,
  url: "https://github.com/owner/name/actions/runs/1",
  ...extra,
});

const situation = (
  runs: ReadonlyArray<RunInfo>,
  extra: Partial<Situation> = {},
): Situation => ({
  defaultBranch: "main",
  head: sha("a"),
  sha: sha("a"),
  runs,
  open: new Map(),
  ...extra,
});

const greens = ["success", "skipped", "neutral"] as const;
const reds = ["failure", "timed_out", "startup_failure"] as const;

const greenRuns = gen.array(
  gen.record({
    workflow: gen.constantFrom(...workflows),
    conclusion: gen.constantFrom(...greens),
  }),
  { minLength: 1, maxLength: 5 },
);

propTest(
  "green runs never give a red finding, and give a green one only with an open failure",
  property(greenRuns, gen.bool(), (all, opened, cx) => {
    const runs = all.map((item) => run(item.workflow, item.conclusion));

    const open = opened
      ? new Map([[runs[0]?.workflow ?? "Build", sha("9")]])
      : new Map();

    const decision = decide(situation(runs, { open }));

    cx.collect(opened ? "open" : "none open");

    expect(Decision.$is("Red")(decision)).toBe(false);
    expect(Decision.$is("Green")(decision)).toBe(opened);
  }),
);

propTest(
  "a commit that isn't the head any more never gives a finding",
  property(
    gen.array(
      gen.record({
        workflow: gen.constantFrom(...workflows),
        conclusion: gen.constantFrom(...greens, ...reds),
      }),
      { minLength: 1, maxLength: 5 },
    ),
    gen.bool(),
    (all, opened) => {
      const runs = all.map((item) => run(item.workflow, item.conclusion));

      const open = opened
        ? new Map(runs.map((item) => [item.workflow, sha("9")]))
        : new Map();

      const decision = decide(
        situation(runs, { head: sha("b"), sha: sha("a"), open }),
      );

      expect(decision._tag).toBe("Nothing");
    },
  ),
);

propTest(
  "a failure on the default branch is red once per commit, and not again after it's reported",
  property(
    gen.constantFrom(...workflows),
    gen.constantFrom(...reds),
    (workflow, conclusion) => {
      const runs = [run(workflow, conclusion)];
      const first = decide(situation(runs));

      expect(first._tag).toBe("Red");

      const again = decide(
        situation(runs, { open: new Map([[workflow, sha("a")]]) }),
      );

      expect(again._tag).toBe("Nothing");

      const next = decide(
        situation(runs, {
          head: sha("c"),
          sha: sha("c"),
          open: new Map([[workflow, sha("a")]]),
        }),
      );

      expect(next._tag).toBe("Red");
    },
  ),
);

propTest(
  "a run that goes on is pending, whatever else passed or failed",
  property(
    gen.constantFrom(...workflows),
    gen.constantFrom(...greens, ...reds),
    (workflow, conclusion) => {
      const other = workflows.find((each) => each !== workflow) ?? "Build";

      const decision = decide(
        situation([run(workflow, null), run(other, conclusion)]),
      );

      expect(decision).toEqual(Decision.Pending({ workflows: [workflow] }));
    },
  ),
);

propTest(
  "the workflow that fired the run running again says nothing, its rerun fires again; another still going is pending",
  property(
    gen.constantFrom(...workflows),
    gen.constantFrom(...greens, ...reds),
    gen.bool(),
    (workflow, conclusion, opened) => {
      const other = workflows.find((each) => each !== workflow) ?? "Build";
      const open = opened ? new Map([[workflow, sha("9")]]) : new Map();

      const rerun = decide(
        situation(
          [run(workflow, null, { attempt: 2 }), run(other, conclusion)],
          { fired: workflow, open },
        ),
      );

      expect(rerun._tag).toBe("Nothing");

      const going = decide(
        situation([run(workflow, conclusion), run(other, null)], {
          fired: workflow,
          open,
        }),
      );

      expect(going).toEqual(Decision.Pending({ workflows: [other] }));
    },
  ),
);

propTest(
  "another branch's runs, and runs of a workflow the input didn't name, say nothing",
  property(gen.constantFrom(...reds), (conclusion) => {
    expect(
      decide(situation([run("Build", conclusion, { branch: "feature" })]))._tag,
    ).toBe("Nothing");

    expect(
      decide(situation([run("Build", conclusion)], { workflow: "Lint" }))._tag,
    ).toBe("Nothing");
  }),
);

propTest(
  "failed jobs that all ran out of rate limit are limited, not red",
  property(
    gen.array(gen.string({ maxLength: 12 }), { minLength: 1, maxLength: 3 }),
    gen.bool(),
    (noise, mixed) => {
      const failed = [run("Build", "failure")];

      const limited = noise.map(
        (text) =>
          `${text}\nAPI rate limit exceeded for user\n##[error]Process completed with exit code 1.`,
      );

      expect(redOrLimited(failed, limited)._tag).toBe("Limited");

      const logs = mixed
        ? [
            ...limited,
            "error: tests failed\n##[error]Process completed with exit code 1.",
          ]
        : limited;

      expect(redOrLimited(failed, logs)._tag).toBe(mixed ? "Red" : "Limited");
    },
  ),
);

propTest(
  "a rate limit named anywhere but just before the failure, such as a passing test's name, is red",
  property(gen.int({ min: 0, max: 200 }), (gap) => {
    const log = [
      "(pass) GitHub: API rate limit exceeded for installation (HTTP 403) is rate-limit",
      ...Array.from(
        { length: failureLines + gap },
        (_, index) => `(pass) test ${index}`,
      ),
      "(fail) a hidden page asks nothing",
      "##[error]Process completed with exit code 1.",
    ].join("\n");

    expect(redOrLimited([run("Build", "failure")], [log])._tag).toBe("Red");
  }),
);

test("a log with no failure line in it isn't limited, whatever it says", () => {
  expect(
    redOrLimited([run("Build", "failure")], ["API rate limit exceeded"])._tag,
  ).toBe("Red");
});

test("only the latest finished run of each workflow counts", () => {
  const { failed, passing } = latest([
    run("Build", "success"),
    run("Build", "failure"),
    run("Lint", "failure"),
    run("Docs", "success"),
  ]);

  expect(failed.map((item) => item.workflow)).toEqual(["Lint"]);
  expect([...passing].toSorted()).toEqual(["Build", "Docs"]);
});

test("cancelled, pull request and dynamic runs say nothing about the branch", () => {
  const { failed, passing } = latest([
    run("Build", "cancelled"),
    run("Build", "failure", { event: "pull_request" }),
    run("Dependabot Updates", "failure", { event: "dynamic" }),
    run("Build", "failure"),
  ]);

  expect(failed).toHaveLength(1);
  expect(passing.size).toBe(0);
});

test("a workflow since removed or turned off doesn't count", () => {
  const { failed } = latest(
    [run("Build", "success"), run("Tooling drift", "failure")],
    new Set(["Build"]),
  );

  expect(failed).toHaveLength(0);
});

test("a pull request branch's runs count, a default branch's don't", () => {
  const runs = [run("Build", "success", { event: "pull_request" })];

  expect(latest(runs).passing.size).toBe(0);
  expect([...latest(runs, undefined, { pullRequests: true }).passing]).toEqual([
    "Build",
  ]);
});

test("a failure notification names its workflow and branch", () => {
  expect(failureOf("Build workflow run failed for main branch")).toEqual({
    workflow: "Build",
    branch: "main",
  });
  expect(
    failureOf(
      "Build and package application workflow run, Attempt #3 failed for dev branch",
    ),
  ).toEqual({ workflow: "Build and package application", branch: "dev" });
  expect(failureOf("Fix the build")).toBeUndefined();
});

test("a log tail keeps the last 100 lines and drops the tidy-up steps", () => {
  const stamp = "2026-12-18T12:00:00.0000000Z";

  const lines = Array.from(
    { length: 150 },
    (_, index) => `${stamp} line ${index}`,
  );

  const raw = [
    `${stamp} ##[group]Run tests`,
    ...lines,
    `${stamp} ##[endgroup]`,
    `${stamp} ##[group]Post Run actions/checkout`,
    `${stamp} cleaning up`,
    `${stamp} ##[endgroup]`,
  ].join("\n");

  const tail = logTail(raw).split("\n");

  expect(tail).toHaveLength(100);
  expect(tail.at(-1)).toBe("line 149");
  expect(tail.join("\n")).not.toContain("cleaning");
});
