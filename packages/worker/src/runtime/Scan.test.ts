/**
 * The scan's readers of what `dot` and git print: the checkout paths of
 * `dot repo list --json` by lowercase slug, the worktrees of `git worktree
 * list --porcelain` without the checkout itself, and the commits of the log
 * format. A line git or dot got wrong is skipped, never thrown on.
 */
import { expect, test } from "bun:test";
import { commitsOf, pathsOf, worktreesOf } from "./Scan.ts";

test("pathsOf maps lowercase slugs to paths and skips entries without either", () => {
  const paths = pathsOf(
    JSON.stringify([
      { path: "/repos/upkeep", github: "timmo001/Upkeep" },
      { path: "/repos/local-only" },
      { path: "/repos/null", github: null },
      { path: "", github: "timmo001/empty" },
      { github: "timmo001/pathless" },
      "nonsense",
    ]),
  );

  expect([...paths]).toEqual([["timmo001/upkeep", "/repos/upkeep"]]);
});

test("pathsOf reads nothing from output that isn't a JSON list", () => {
  expect(pathsOf("not json").size).toBe(0);
  expect(pathsOf("{}").size).toBe(0);
  expect(pathsOf("").size).toBe(0);
});

test("worktreesOf drops the checkout itself and names a detached head", () => {
  const porcelain = [
    "worktree /repos/upkeep",
    "HEAD aaaaaaa",
    "branch refs/heads/main",
    "",
    "worktree /repos/upkeep-wt-brief",
    "HEAD bbbbbbb",
    "branch refs/heads/coordinator-brief",
    "",
    "worktree /repos/upkeep-wt-old",
    "HEAD ccccccc",
    "detached",
    "",
  ].join("\n");

  expect(worktreesOf(porcelain)).toEqual([
    { path: "/repos/upkeep-wt-brief", branch: "coordinator-brief" },
    { path: "/repos/upkeep-wt-old", branch: "(detached)" },
  ]);
  expect(worktreesOf("worktree /repos/upkeep\nHEAD a\n")).toEqual([]);
});

test("commitsOf reads sha and subject, keeps a subject's own separators and skips blank lines", () => {
  expect(
    commitsOf(
      ["abc1234\x1fFix the brief", "", "def5678\x1fA\x1fB", "9999999\x1f"].join(
        "\n",
      ),
    ),
  ).toEqual([
    { sha: "abc1234", subject: "Fix the brief" },
    { sha: "def5678", subject: "A\x1fB" },
    { sha: "9999999", subject: "" },
  ]);
  expect(commitsOf("")).toEqual([]);
});
