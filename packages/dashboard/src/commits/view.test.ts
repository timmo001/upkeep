/**
 * What the Commits sheet works out, as properties: a commit is named by its
 * repository and sha, the next page joins the rows without repeating or
 * reordering any, times read as how long ago until a commit is over a month
 * old, and a row names its repository only when there's more than one to
 * show.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug } from "@upkeep/api/ids";
import type { Commit } from "@upkeep/api/sidebar";
import { appended, keyOf, refOf, showsRepository, timeText } from "./view.ts";

const commit = (
  sha: string,
  repo = "timmo001/upkeep",
  extra: Partial<Commit> = {},
): Commit => ({
  repo: RepoSlug.make(repo),
  sha,
  subject: `Change ${sha}`,
  author: "timmo001",
  at: 1000,
  url: `https://github.com/${repo}/commit/${sha}`,
  standing: "pushed",
  ...extra,
});

const commits = gen.array(
  gen.constantFrom("a", "b", "c", "d", "e", "f").map((sha) => commit(sha)),
  { maxLength: 12 },
);

propTest(
  "the next page joins the rows without repeating one or moving one that is there",
  property(gen.record({ rows: commits, page: commits }), ({ rows, page }) => {
    const joined = appended(rows, page);

    expect(joined.slice(0, rows.length)).toEqual(rows);
    expect(new Set(joined.map(keyOf)).size).toBe(
      new Set([...rows, ...page].map(keyOf)).size,
    );
  }),
);

propTest(
  "a commit's name reads back as its repository and sha",
  property(
    gen.record({
      repo: gen.constantFrom("timmo001/upkeep", "home-assistant/core"),
      digits: gen.array(gen.constantFrom(..."0123456789abcdef".split("")), {
        minLength: 7,
        maxLength: 40,
      }),
    }),
    ({ repo, digits }) => {
      const ref = { repo: RepoSlug.make(repo), sha: digits.join("") };

      expect(refOf(keyOf(ref))).toEqual(ref);
    },
  ),
);

propTest(
  "a comparison's name reads back as its repository, base and head",
  property(
    gen.record({
      base: gen.constantFrom("main", "release/1.2", "abc1234", "v1.0.0"),
      head: gen.constantFrom("feature/a@b", "def5678", "2026.12.1"),
    }),
    ({ base, head }) => {
      const ref = { repo: RepoSlug.make("timmo001/upkeep"), base, head };

      expect(refOf(keyOf(ref))).toEqual(ref);
    },
  ),
);

test("a name with no repository, or no sha or comparison, is nothing", () => {
  for (const bad of [
    "",
    "abc1234",
    "timmo001/upkeep@",
    "upkeep@abc1234",
    "timmo001/upkeep@main",
    "timmo001/upkeep@main...",
    "timmo001/upkeep@a...b...c",
  ])
    expect(refOf(bad)).toBeUndefined();
});

propTest(
  "a row names its repository only with several repositories and none picked",
  property(
    gen.record({
      repos: gen.uniqueArray(gen.constantFrom("a/a", "a/b", "b/a", "b/b"), {
        maxLength: 4,
      }),
      chosen: gen.constantFrom(undefined, "a/a", "b/b"),
    }),
    ({ repos, chosen }) => {
      expect(
        showsRepository(
          repos.map((repo) => RepoSlug.make(repo)),
          chosen === undefined ? undefined : RepoSlug.make(chosen),
        ),
      ).toBe(chosen === undefined && new Set(repos).size > 1);
    },
  ),
);

test("a commit's time is how long ago, or its date once it is over a month old", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");

  expect(timeText(now - 10_000, now)).toBe("now");
  expect(timeText(now - 5 * 60_000, now)).toBe("5m ago");
  expect(timeText(now - 3 * 24 * 60 * 60_000, now)).toBe("3d ago");
  expect(timeText(Date.parse("2026-09-01T12:00:00Z"), now)).toMatch(/2026/);
  expect(timeText(0, now)).toBe("");
});
