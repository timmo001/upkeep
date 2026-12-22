/**
 * What the right column works out, as properties: the needs for the scope are
 * exactly those of the coordinator (or all of them), the rest are counted as
 * elsewhere, the first is the first in the order given; not-live commits are
 * all shown, before at most a few of the rest in the order given; a note past
 * its ttl or marked running is not a note; the catch-up says nothing new when
 * it is quiet and counts what it has otherwise; a commit names its repository
 * only when the list is of several, and no two of them read alike.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Tile } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { CatchUp, Commit } from "@upkeep/api/sidebar";
import { DateTime } from "effect";
import {
  catchUpText,
  columnOf,
  commitsShown,
  lineOf,
  recentLive,
  repoLabel,
  webLink,
} from "./view.ts";

const coordinators = ["upkeep", "kestrel", "dotfiles"].map((id) =>
  CoordinatorId.make(id),
);

propTest(
  "needs for the scope are the coordinator's, or all, and the rest are elsewhere",
  property(
    gen.record({
      needs: gen.array(
        gen.record({
          coordinator: gen.constantFrom(...coordinators),
          title: gen.string({ minLength: 1, maxLength: 10 }),
        }),
        { maxLength: 20 },
      ),
      scope: gen.constantFrom("here", "all"),
      selected: gen.constantFrom(...coordinators),
    }),
    ({ needs, scope, selected }) => {
      const line = lineOf(needs, scope, selected);

      const mine = needs.filter(
        (need) => scope === "all" || need.coordinator === selected,
      );

      expect(line.count).toBe(mine.length);
      expect(line.count + line.elsewhere).toBe(needs.length);
      expect(line.first).toBe(mine[0]?.title);

      if (scope === "all") expect(line.elsewhere).toBe(0);
    },
  ),
);

const commit = (sha: string, standing: Commit["standing"]): Commit => ({
  repo: RepoSlug.make("timmo001/upkeep"),
  sha,
  subject: sha,
  author: "me",
  at: 0,
  url: `https://github.com/timmo001/upkeep/commit/${sha}`,
  standing,
});

propTest(
  "every not-live commit is shown, first, then only the newest few of the rest in order",
  property(
    gen.array(gen.constantFrom("pushed", "not-live", "live"), {
      maxLength: 30,
    }),
    (standings) => {
      const commits = standings.map((standing, index) =>
        commit(`c${index}`, standing),
      );

      const shown = commitsShown(commits);
      const notLive = commits.filter((each) => each.standing === "not-live");
      const rest = commits.filter((each) => each.standing !== "not-live");

      expect(shown.slice(0, notLive.length)).toEqual(notLive);
      expect(shown.slice(notLive.length)).toEqual(rest.slice(0, recentLive));
    },
  ),
);

// GitHub reads `acme/upkeep` and `acme/Upkeep` as one repository
const slugs = gen.uniqueArray(
  gen
    .record({
      owner: gen.constantFrom("acme", "globex", "timmo001"),
      name: gen.constantFrom("upkeep", "Upkeep", "kestrel", "docs"),
    })
    .map(({ owner, name }) => RepoSlug.make(`${owner}/${name}`)),
  { minLength: 1, maxLength: 6, by: (repo) => repo.toLowerCase() },
);

propTest(
  "a commit names its repository only among several, short unless another has the same name",
  property(slugs, (repos) => {
    const labels = repos.map((repo) => repoLabel(repo, repos));

    if (repos.length === 1) {
      expect(labels).toEqual([undefined]);

      return;
    }

    // Two repositories never read the same, whatever their names share
    expect(new Set(labels.map((label) => label?.toLowerCase())).size).toBe(
      repos.length,
    );

    for (const [index, repo] of repos.entries()) {
      const [, name = ""] = repo.split("/");

      const shared = repos.filter(
        (each) => each.split("/")[1]?.toLowerCase() === name.toLowerCase(),
      ).length;

      expect(labels[index]).toBe(shared > 1 ? repo : name);
    }
  }),
);

const now = DateTime.makeUnsafe("2026-12-18T14:00:00.000Z");

propTest(
  "the status rows are the server's, and the notes only the coordinator's own that still last",
  property(
    gen.array(
      gen.record({
        by: gen.constantFrom("server", "coordinator"),
        kind: gen.constantFrom(undefined, "note", "running"),
        ttl: gen.int({ min: 1, max: 1000 }),
        age: gen.int({ min: 0, max: 2_000_000 }),
      }),
      { maxLength: 12 },
    ),
    (made) => {
      const tiles = made.map((each, index): Tile => ({
        label: `tile ${index}`,
        value: "v",
        state: "ok",
        ttl: each.ttl,
        setAt: DateTime.subtract(now, { milliseconds: each.age }),
        by: each.by,
        ...(each.kind !== undefined && { kind: each.kind }),
      }));

      const { status, notes } = columnOf(tiles, now);

      expect(status).toEqual(tiles.filter((tile) => tile.by === "server"));

      for (const note of notes) {
        const given = made[Number(note.label.slice(5))];

        expect(note.by).toBe("coordinator");
        expect(note.kind).not.toBe("running");
        expect(given && given.age <= given.ttl * 1000).toBe(true);
      }

      expect(notes.length).toBe(
        made.filter(
          (each) =>
            each.by === "coordinator" &&
            each.kind !== "running" &&
            each.age <= each.ttl * 1000,
        ).length,
      );
    },
  ),
);

const catchUp = (fields: Partial<CatchUp> = {}): CatchUp => ({
  coordinator: CoordinatorId.make("upkeep"),
  since: Date.parse("2026-12-18T11:20:00"),
  seen: true,
  commits: 0,
  live: 0,
  notLive: 0,
  finished: 0,
  moved: 0,
  answered: 0,
  ...fields,
});

const noon = Date.parse("2026-12-18T12:00:00");

test("a quiet catch-up says nothing is new, and a busy one counts what it has", () => {
  expect(catchUpText(catchUp(), noon)).toMatch(/^Nothing new since /);

  expect(
    catchUpText(
      catchUp({ commits: 14, live: 11, notLive: 3, finished: 2, answered: 1 }),
      noon,
    ),
  ).toMatch(
    /^Since .+: 14 commits, 11 live, 3 not yet, 2 pieces of work done, 1 decision answered\.$/,
  );

  expect(catchUpText(catchUp({ seen: false, commits: 1, live: 1 }), noon)).toBe(
    "Since the last day: 1 commit, 1 live.",
  );

  expect(catchUpText(catchUp({ commits: 39, finished: 1 }), noon)).toMatch(
    /^Since .+: 39 commits, 1 piece of work done\.$/,
  );
});

test("only a web address is a link a tile can open", () => {
  expect(webLink("https://example.com/a?b=1")).toBe(
    "https://example.com/a?b=1",
  );
  expect(webLink("http://localhost:3000")).toBe("http://localhost:3000/");
  expect(webLink("javascript:alert(1)")).toBeUndefined();
  expect(webLink("data:text/html,x")).toBeUndefined();
  expect(webLink("not a link")).toBeUndefined();
  expect(webLink(undefined)).toBeUndefined();
});
