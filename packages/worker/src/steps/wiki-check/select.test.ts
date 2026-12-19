/**
 * What `wiki-check` chooses, as properties: never more than `perRun` entries,
 * oldest verification first (never verified before any), a page verified
 * within `staleDays` never chosen, only the checked kinds, and in a
 * coordinator's remit when one is named. Work counts as stale only past its
 * limit.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { DateTime } from "effect";
import {
  checkedKinds,
  isStale,
  selectEntries,
  type Candidate,
} from "./select.ts";

const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 19);

const kinds = [
  "repo",
  "source",
  "coordinator",
  "automation",
  "interests",
  "machine",
  "note",
] as const;

const entry = gen.record({
  kind: gen.constantFrom(...kinds),
  daysAgo: gen.int({ min: -1, max: 90 }),
  never: gen.bool(),
  coordinator: gen.constantFrom("a", "b", "c"),
});

const entries = gen.array(entry, { minLength: 0, maxLength: 12 });

interface Made {
  readonly kind: (typeof kinds)[number];
  readonly daysAgo: number;
  readonly never: boolean;
  readonly coordinator: string;
}

const candidates = (made: ReadonlyArray<Made>): ReadonlyArray<Candidate> =>
  made.map((each, index): Candidate => ({
    path: `pages/${index}`,
    kind: each.kind,
    coordinators: [each.coordinator],
    ...(!each.never && {
      verifiedAt: DateTime.makeUnsafe(now - each.daysAgo * day),
    }),
  }));

const verified = (each: Candidate) =>
  each.verifiedAt === undefined
    ? Number.NEGATIVE_INFINITY
    : DateTime.toEpochMillis(each.verifiedAt);

propTest(
  "at most perRun entries, oldest verification first, none fresh",
  property(
    entries,
    gen.int({ min: 0, max: 8 }),
    gen.int({ min: 1, max: 60 }),
    (made, perRun, staleDays, cx) => {
      const all = candidates(made);
      const chosen = selectEntries(all, { now, staleDays, perRun });

      cx.collect(chosen.length === 0 ? "none" : "some");

      expect(chosen.length).toBeLessThanOrEqual(perRun);

      for (const each of chosen) {
        expect(checkedKinds).toContain(each.kind);
        expect(now - verified(each)).toBeGreaterThan(staleDays * day);
      }

      const times = chosen.map(verified);

      expect(times).toEqual(times.toSorted((a, b) => a - b));

      const left = all.filter(
        (each) =>
          !chosen.includes(each) &&
          checkedKinds.includes(each.kind) &&
          now - verified(each) > staleDays * day,
      );

      if (chosen.length === perRun)
        for (const each of left)
          expect(verified(each)).toBeGreaterThanOrEqual(Math.max(...times));
      else expect(left).toEqual([]);
    },
  ),
);

propTest(
  "only the named coordinator's pages are chosen",
  property(entries, gen.constantFrom("a", "b", "c"), (made, coordinator) => {
    const chosen = selectEntries(candidates(made), {
      now,
      staleDays: 30,
      perRun: 12,
      coordinator,
    });

    for (const each of chosen) expect(each.coordinators).toContain(coordinator);
  }),
);

propTest(
  "work is stale only past its limit",
  property(
    gen.int({ min: 0, max: 60 }),
    gen.int({ min: 1, max: 30 }),
    gen.bool(),
    (daysAgo, days, logged) => {
      const at = now - daysAgo * day;

      expect(
        isStale({
          now,
          days,
          lastEntryAt: logged ? at : undefined,
          createdAt: logged ? now : at,
        }),
      ).toBe(daysAgo > days);
    },
  ),
);
