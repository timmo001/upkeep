import { describe, expect, test } from "bun:test";
import { RepoSlug } from "@upkeep/api/ids";
import { Schema } from "effect";
import { githubTargetOf, itemUrlOf, type GithubTarget } from "./github-link.ts";

const repo = Schema.decodeSync(RepoSlug)("timmo001/upkeep");
const at = (tail: string) => `https://github.com/${repo}${tail}`;
const sha = "fc8b44df635745c53035ecdda795f415a633d11c";

const commit = (of: string) => ({
  area: "commits" as const,
  params: { commit: { repo, sha: of } },
});

const range = (base: string, head: string) => ({
  area: "commits" as const,
  params: { range: { repo, base, head } },
});

const item = (path: string) => ({
  area: "pull-requests" as const,
  params: { item: at(path) },
});

describe("githubTargetOf", () => {
  test.each<[string, GithubTarget]>([
    [at(`/commit/${sha}`), commit(sha)],
    [at("/commit/FC8B44D?diff=split#diff-1"), commit("fc8b44d")],
    [`http://www.github.com/${repo}.git/commit/fc8b44d/`, commit("fc8b44d")],
    [at("/compare/main...in-app-views"), range("main", "in-app-views")],
    [at("/compare/v1.2.0...v1.3.0?w=1#files"), range("v1.2.0", "v1.3.0")],
    [at("/compare/main...feature/links/"), range("main", "feature/links")],
    [at("/compare/main...fix%2Fone"), range("main", "fix/one")],
    [at("/pull/12"), item("/pull/12")],
    [at("/pull/12/files#r99"), item("/pull/12")],
    [at(`/pull/12/commits/${sha}`), item("/pull/12")],
    [at("/issues/7?q=1#issuecomment-2"), item("/issues/7")],
  ])("has a page for %s", (address, target) => {
    expect(githubTargetOf(address)).toEqual(target);
  });

  test.each([
    at(""),
    at("/commits/main"),
    at("/commit/fc8b4"),
    at("/commit/main"),
    at(`/commit/${sha}.patch`),
    at("/commit/fc8b44d/checks"),
    at("/compare/in-app-views"),
    at("/compare/main..in-app-views"),
    at("/compare/main...someone:in-app-views"),
    at("/compare/main...someone:upkeep:in-app-views"),
    at("/compare/main...HEAD~2"),
    at("/compare/main...in-app-views.diff"),
    at("/compare/main...in-app-views?expand=1"),
    at("/compare/main...in-app-views?quick_pull=1&title=One"),
    at("/compare/main...%E0%A4%A"),
    at("/pull/new/in-app-views"),
    at("/pull/12.diff"),
    at("/pulls"),
    at("/issues/new"),
    at("/actions/runs/1/job/2"),
    at("/blob/main/README.md"),
    at("/releases/tag/v1"),
    at("/discussions/3"),
    "https://github.com/timmo001",
    `https://gitlab.com/${repo}/commit/${sha}`,
    `https://github.com.example.com/${repo}/pull/1`,
    `https://gist.github.com/${repo}/pull/1`,
    `https://example.com/?to=https://github.com/${repo}/pull/1`,
    "/?sheet=commits",
  ])("leaves %s outside", (address) => {
    expect(githubTargetOf(address)).toBeUndefined();
  });
});

test("an item's own page drops what's under it, and nothing else has one", () => {
  expect(itemUrlOf(at("/pull/3/files"))).toBe(at("/pull/3"));
  expect(itemUrlOf(at(`/commit/${sha}`))).toBeUndefined();
});
