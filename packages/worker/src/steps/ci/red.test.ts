/**
 * Property tests of the `ci` step's decision: green runs never give a red
 * finding, a superseded commit never gives a finding, a rate-limited failure
 * is no finding, green gives one only for an open failure, a failure already
 * reported at a commit isn't reported again, and each workflow is judged
 * without waiting for the others.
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
  "a failure is reported while another workflow still runs",
  property(
    gen.constantFrom(...workflows),
    gen.constantFrom(...reds),
    (workflow, conclusion) => {
      const other = workflows.find((each) => each !== workflow) ?? "Build";
      const failed = run(workflow, conclusion);

      expect(decide(situation([run(other, null), failed]))).toEqual(
        Decision.Red({ failed: [failed] }),
      );
    },
  ),
);

propTest(
  "with nothing failed and a workflow still running, a pass says nothing unless it clears an open failure",
  property(
    gen.constantFrom(...workflows),
    gen.constantFrom(...greens),
    gen.bool(),
    (workflow, conclusion, opened) => {
      const other = workflows.find((each) => each !== workflow) ?? "Build";

      const decision = decide(
        situation([run(other, null), run(workflow, conclusion)], {
          fired: workflow,
          open: opened ? new Map([[workflow, sha("9")]]) : new Map(),
        }),
      );

      if (opened)
        expect(decision).toEqual(Decision.Green({ workflows: [workflow] }));
      else expect(decision._tag).toBe("Nothing");
    },
  ),
);

propTest(
  "the workflow that fired the run running again says nothing, its rerun fires again",
  property(
    gen.constantFrom(...workflows),
    gen.constantFrom(...greens, ...reds),
    gen.bool(),
    (workflow, conclusion, opened) => {
      const other = workflows.find((each) => each !== workflow) ?? "Build";

      const rerun = decide(
        situation(
          [run(workflow, null, { attempt: 2 }), run(other, conclusion)],
          {
            fired: workflow,
            open: opened ? new Map([[workflow, sha("9")]]) : new Map(),
          },
        ),
      );

      expect(rerun._tag).toBe("Nothing");
    },
  ),
);

test("a cancelled run isn't a failure, on its own or when a newer push cancelled it", () => {
  const cancelled = [run("Docs", "cancelled"), run("Build", null)];

  expect(decide(situation(cancelled, { fired: "Docs" }))._tag).toBe("Nothing");

  expect(
    decide(
      situation(cancelled, {
        head: sha("b"),
        open: new Map([["Docs", sha("9")]]),
      }),
    )._tag,
  ).toBe("Nothing");
});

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

const stamped = (lines: ReadonlyArray<string>) =>
  lines
    .map(
      (line, index) =>
        `2026-12-18T19:56:${String(index % 60).padStart(2, "0")}.${String(index).padStart(7, "0")}Z ${line}`,
    )
    .join("\n");

const removingAuth = [
  "##[group]Removing auth",
  "Removing SSH command configuration",
  "[command]/usr/bin/git config --local --name-only --get-regexp core\\.sshCommand",
  "Removing HTTP extra header",
  "[command]/usr/bin/git config --local --name-only --get-regexp http\\.https\\:\\/\\/github\\.com\\/\\.extraheader",
  "Removing includeIf entries pointing to credentials config files",
  "[command]/usr/bin/git config --local --name-only --get-regexp ^includeIf\\.gitdir:",
  ...Array.from(
    { length: 16 },
    (_, index) =>
      `[command]/usr/bin/git config --local --unset includeif.gitdir:/github/workspace/${index}.path`,
  ),
  "Removing credentials config '/home/runner/work/_temp/git-credentials.config'",
  "##[endgroup]",
];

const checkout = (failure: string) => [
  "##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "with:",
  "  persist-credentials: false",
  "##[endgroup]",
  "Syncing repository: timmo001/upkeep",
  "##[group]Fetching the repository",
  "[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune origin",
  `##[error]${failure}`,
  "The process '/usr/bin/git' failed with exit code 128",
  "Waiting 20 seconds before trying again",
  "[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune origin",
  `##[error]${failure}`,
  "The process '/usr/bin/git' failed with exit code 128",
  "Waiting 14 seconds before trying again",
  "[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune origin",
  `##[error]${failure}`,
  ...removingAuth,
  "##[error]The process '/usr/bin/git' failed with exit code 128",
  "##[group]Post Run actions/checkout",
  "[command]/usr/bin/git version",
  "##[endgroup]",
];

test("a checkout that retried, cleaned up and ended on its exit code is limited when the fetch was", () => {
  const log = stamped(
    checkout(
      "fatal: unable to access 'https://github.com/timmo001/upkeep/': The requested URL returned error: 403 API rate limit exceeded for installation",
    ),
  );

  expect(redOrLimited([run("Deploy", "failure")], [log])._tag).toBe("Limited");
});

test("a checkout that fails for another reason is red, whatever its exit code says", () => {
  const log = stamped(
    checkout(
      "fatal: unable to access 'https://github.com/timmo001/upkeep/': Failed to connect to github.com port 443 after 47 ms: Could not connect to server",
    ),
  );

  expect(redOrLimited([run("Deploy", "failure")], [log])._tag).toBe("Red");
});

test("an exit code error doesn't borrow a rate limit from an earlier step", () => {
  const log = stamped([
    ...checkout("fatal: secondary rate limit"),
    "##[group]Run mise run test",
    ...Array.from({ length: 20 }, (_, index) => `(pass) test ${index}`),
    "(fail) a real failure",
    "##[error]Process completed with exit code 1.",
  ]);

  expect(redOrLimited([run("Build", "failure")], [log])._tag).toBe("Red");
});

test("a passing test named for rate limits next to a real failure is red", () => {
  const prefix = "\u001b[34m[test]\u001b[0m";

  const log = stamped([
    "##[group]Run mise run test",
    `${prefix} @upkeep/api test: (pass) GitHub: API rate limit exceeded for installation (HTTP 403) is rate-limit`,
    `${prefix} @upkeep/api test: (pass) GitHub: You have exceeded a secondary rate limit (HTTP 403) is rate-limit`,
    `${prefix} @upkeep/api test: (pass) only a lost lease or a rate limit on a firing that can be replayed is retried [2.91ms]`,
    ...Array.from(
      { length: 4 },
      (_, index) => `${prefix} @upkeep/api test: (pass) other ${index} [0.1ms]`,
    ),
    `${prefix} @upkeep/dashboard test: (fail) a hidden page asks nothing [90.03ms]`,
    `${prefix} @upkeep/worker test:  673 pass`,
    `${prefix} @upkeep/worker test:  1 fail`,
    "\u001b[2mFinished in 147.74s\u001b[0m",
    `${prefix} \u001b[31mERROR\u001b[0m task failed`,
    "##[error]Process completed with exit code 1.",
    "##[group]Post job cleanup.",
  ]);

  expect(redOrLimited([run("Build", "failure")], [log])._tag).toBe("Red");
});

test("a gh api secondary rate limit that fails its step is limited", () => {
  const log = stamped([
    "##[group]Run gh api repos/timmo001/upkeep/releases -f tag_name=0.91.0",
    "env:",
    "  GH_TOKEN: ***",
    "##[endgroup]",
    "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub Support for help, please include the request ID 9C3A:1F2E:5B7D:A1C4:6762F8E3. (HTTP 403)",
    "##[error]Process completed with exit code 1.",
  ]);

  expect(redOrLimited([run("Release", "failure")], [log])._tag).toBe("Limited");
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
