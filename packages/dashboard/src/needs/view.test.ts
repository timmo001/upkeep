/**
 * What the right column works out, as properties: the needs for the scope are
 * exactly those of the coordinator (or all of them), the rest are counted as
 * elsewhere, the first is the first in the order given; not-live commits are
 * all shown, before at most a few of the rest in the order given; a stale tile
 * is never drawn as a state it was; the catch-up says nothing new when it is
 * quiet and counts what it has otherwise.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { CatchUp, Commit } from "@upkeep/api/sidebar";
import { DateTime } from "effect";
import {
  catchUpText,
  commitsShown,
  lineOf,
  recentLive,
  tileTone,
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

const now = DateTime.makeUnsafe("2026-12-18T14:00:00.000Z");

propTest(
  "a stale tile is never drawn as the state it had; a current one by its state",
  property(
    gen.record({
      state: gen.constantFrom("ok", "warn", "off"),
      ttl: gen.int({ min: 1, max: 1000 }),
      age: gen.int({ min: 0, max: 2_000_000 }),
    }),
    ({ state, ttl, age }) => {
      const tone = tileTone(
        { state, ttl, setAt: DateTime.subtract(now, { milliseconds: age }) },
        now,
      );

      const tones = { ok: "success", warn: "warning", off: "neutral" } as const;

      expect(tone).toBe(age > ttl * 1000 ? "neutral" : tones[state]);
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
