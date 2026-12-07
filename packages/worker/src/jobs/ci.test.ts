/** How the ci job reads a default branch and its failure notifications. */
import { expect, test } from "bun:test";
import type { Workflow } from "@timmo001/effect-gh";
import { failureOf, latest } from "./ci";

const run = (
  workflowName: string,
  conclusion: string | null,
  extra: Partial<Workflow.Run> = {},
): Workflow.Run => ({
  databaseId: 1,
  attempt: 1,
  headBranch: "main",
  headSha: "abc1234",
  status: "completed",
  conclusion,
  url: "https://github.com/owner/name/actions/runs/1",
  workflowName,
  name: workflowName,
  event: "push",
  ...extra,
});

const active = new Set(["Build", "Lint", "Docs"]);

test("only the latest finished run of each workflow counts", () => {
  const { failed, passing } = latest(
    [
      run("Build", "success"),
      run("Build", "failure"),
      run("Lint", "failure"),
      run("Docs", "success"),
    ],
    active,
  );

  expect(failed.map((item) => item.workflowName)).toEqual(["Lint"]);
  expect([...passing].toSorted()).toEqual(["Build", "Docs"]);
});

test("a workflow still running isn't red for the old run before it", () => {
  const { failed, passing, pending } = latest(
    [
      run("Build", null, { status: "in_progress" }),
      run("Build", "failure"),
      run("Lint", null, { status: "queued" }),
      run("Lint", "success"),
    ],
    active,
  );

  expect(failed).toHaveLength(0);
  expect(passing.size).toBe(0);
  expect([...pending].toSorted()).toEqual(["Build", "Lint"]);
});

test("cancelled, pull request and dynamic runs say nothing about the branch", () => {
  const { failed, passing } = latest(
    [
      run("Build", "cancelled"),
      run("Build", "failure", { event: "pull_request" }),
      run("Dependabot Updates", "failure", { event: "dynamic" }),
      run("Build", "failure"),
    ],
    new Set([...active, "Dependabot Updates"]),
  );

  expect(failed).toHaveLength(1);
  expect(passing.size).toBe(0);
});

test("a workflow since removed or turned off doesn't count", () => {
  const { failed } = latest(
    [run("Build", "success"), run("Tooling drift", "failure")],
    active,
  );

  expect(failed).toHaveLength(0);
});

test("a failure notification names its workflow and branch", () => {
  expect(failureOf("Build workflow run failed for main branch")).toEqual({
    workflow: "Build",
    branch: "main",
  });
  expect(
    failureOf(
      "Labeler workflow run failed at startup for skeleton-cards branch",
    ),
  ).toEqual({ workflow: "Labeler", branch: "skeleton-cards" });
  expect(
    failureOf(
      "Build and package application workflow run, Attempt #3 failed for dev branch",
    ),
  ).toEqual({ workflow: "Build and package application", branch: "dev" });
  expect(failureOf("Fix the build")).toBeUndefined();
});

test("a pull request branch's runs count, a default branch's don't", () => {
  const runs = [run("Build", "success", { event: "pull_request" })];

  expect(latest(runs, active).passing.size).toBe(0);
  expect([...latest(runs, active, { pullRequests: true }).passing]).toEqual([
    "Build",
  ]);
});
