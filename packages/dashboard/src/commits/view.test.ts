/**
 * What the Commits sheet works out, as properties: a commit is one row keyed by
 * its repository and sha, the next page joins the rows without repeating or
 * reordering any, times read as how long ago until a commit is over a month
 * old, and the Repository column shows only when there's more than one to
 * show.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug } from "@upkeep/api/ids";
import type { Commit } from "@upkeep/api/sidebar";
import { appended, rowOf, showsRepository, timeText } from "./view.ts";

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

const keys = gen.array(
  gen
    .constantFrom("a", "b", "c", "d", "e", "f")
    .map((sha) => rowOf(commit(sha))),
  { maxLength: 12 },
);

propTest(
  "the next page joins the rows without repeating one or moving one that is there",
  property(gen.record({ rows: keys, page: keys }), ({ rows, page }) => {
    const joined = appended(rows, page);

    expect(joined.slice(0, rows.length)).toEqual(rows);
    expect(new Set(joined.map((row) => row.key)).size).toBe(
      new Set([...rows, ...page].map((row) => row.key)).size,
    );
  }),
);

propTest(
  "the Repository column shows only with several repositories and none picked",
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

test("a row is keyed by repository and sha, shows the short sha, and names the machines behind", () => {
  const row = rowOf(
    commit("0123456789abcdef", "timmo001/upkeep", {
      standing: "live",
      behind: ["Laptop", "Station"],
    }),
  );

  expect(row.key).toBe("timmo001/upkeep@0123456789abcdef");
  expect(row.sha).toBe("0123456");
  expect(row.behind).toBe("Laptop, Station");
  expect(rowOf(commit("abcdef0")).behind).toBe("");
});

test("a commit's time is how long ago, or its date once it is over a month old", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");

  expect(timeText(now - 10_000, now)).toBe("now");
  expect(timeText(now - 5 * 60_000, now)).toBe("5m ago");
  expect(timeText(now - 3 * 24 * 60 * 60_000, now)).toBe("3d ago");
  expect(timeText(Date.parse("2026-09-01T12:00:00Z"), now)).toMatch(/2026/);
  expect(timeText(0, now)).toBe("");
});
