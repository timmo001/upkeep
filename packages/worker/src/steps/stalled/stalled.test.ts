/**
 * Which update pull requests `stalled-updates` takes over: examples from
 * `pre-rebuild`, and as properties that `checksOf` reads any generated set of
 * check runs the one way (failed only once every run has finished and one
 * didn't pass) and `leftBecause` leaves drafts, forks, pending and passing
 * ones, taking over only an unblocked pull request whose checks failed.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { checksOf, leftBecause, type PullRequest } from "./pr.ts";

const pr: PullRequest = {
  number: 12,
  title: "Update dependency effect to v4.2.0",
  html_url: "https://github.com/owner/name/pull/12",
  draft: false,
  mergeable: true,
  user: { login: "renovate[bot]" },
  head: { ref: "deps/effect", sha: "abc", repo: { full_name: "owner/name" } },
  base: {
    ref: "main",
    repo: {
      full_name: "owner/name",
      default_branch: "main",
      archived: false,
      fork: false,
    },
  },
};

const run = (status: string, conclusion: string | null) => ({
  status,
  conclusion,
});

test("checks fail only once every run has finished and one didn't pass", () => {
  expect(checksOf([])).toBe("none");
  expect(
    checksOf([run("completed", "failure"), run("in_progress", null)]),
  ).toBe("pending");
  expect(
    checksOf([run("completed", "success"), run("completed", "skipped")]),
  ).toBe("passed");
  expect(
    checksOf([run("completed", "success"), run("completed", "failure")]),
  ).toBe("failed");
});

test("an update into the default branch with failed checks is taken over, whatever its branch prefix", () => {
  expect(leftBecause(pr, "failed")).toBeUndefined();
  expect(
    leftBecause(
      { ...pr, mergeable: null, user: { login: "dependabot[bot]" } },
      "failed",
    ),
  ).toBeUndefined();
});

test("anything its updater can still merge or rebase, or isn't a plain update, is left", () => {
  expect(leftBecause(pr, "passed")).toBeDefined();
  expect(leftBecause(pr, "pending")).toBeDefined();
  expect(leftBecause(pr, "none")).toBeDefined();
  expect(leftBecause({ ...pr, draft: true }, "failed")).toBeDefined();
  expect(leftBecause({ ...pr, mergeable: false }, "failed")).toBeDefined();
  expect(
    leftBecause({ ...pr, title: `${pr.title} - abandoned` }, "failed"),
  ).toBeDefined();
  expect(
    leftBecause({ ...pr, title: "Configure Renovate" }, "failed"),
  ).toBeDefined();
  expect(
    leftBecause(
      { ...pr, head: { ...pr.head, ref: "renovate/configure" } },
      "failed",
    ),
  ).toBeDefined();
  expect(
    leftBecause(
      { ...pr, head: { ...pr.head, repo: { full_name: "fork/name" } } },
      "failed",
    ),
  ).toBeDefined();
  expect(
    leftBecause({ ...pr, base: { ...pr.base, ref: "next" } }, "failed"),
  ).toBeDefined();
});

const status = gen.constantFrom(
  "completed",
  "in_progress",
  "queued",
  "waiting",
);

const conclusion = gen.constantFrom(
  null,
  "success",
  "skipped",
  "neutral",
  "failure",
  "cancelled",
  "timed_out",
);

const runs = gen.array(
  gen.tuple(status, conclusion).map(([each, how]) => run(each, how)),
  { maxLength: 8 },
);

const passing = new Set(["success", "skipped", "neutral"]);

propTest(
  "checks are failed only when every run finished and one didn't pass",
  property(runs, (all) => {
    const expected =
      all.length === 0
        ? "none"
        : all.some((each) => each.status !== "completed")
          ? "pending"
          : all.every((each) => passing.has(each.conclusion ?? ""))
            ? "passed"
            : "failed";

    expect(checksOf(all)).toBe(expected);
  }),
);

const checks = gen.constantFrom("failed", "passed", "pending", "none");

const flaws = gen.tuple(
  gen.bool(),
  gen.bool(),
  gen.constantFrom(null, true, false),
  gen.bool(),
);

propTest(
  "a pull request is taken over only when nothing blocks it and its checks failed",
  property(checks, flaws, (outcome, [draft, fork, mergeable, other]) => {
    const subject: PullRequest = {
      ...pr,
      draft,
      mergeable,
      head: {
        ...pr.head,
        repo: { full_name: fork ? "fork/name" : "owner/name" },
      },
      base: { ...pr.base, ref: other ? "next" : "main" },
    };

    const blocked = draft || fork || mergeable === false || other;
    const because = leftBecause(subject, outcome);

    expect(because === undefined).toBe(!blocked && outcome === "failed");
  }),
);
