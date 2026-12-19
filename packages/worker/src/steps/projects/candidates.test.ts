/**
 * Property tests of which repositories `projects-candidates` finds: never a
 * private or archived one, always a public one pushed or made after the
 * cursor, never one that did neither; and the cursor only moves forward.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { candidate, listable, newest, type Repo } from "./candidates.ts";

const base = Date.parse("2026-12-01T00:00:00Z");

const at = (hours: number) => new Date(base + hours * 3_600_000).toISOString();

const repo = gen
  .tuple(
    gen.int({ min: -100, max: 100 }),
    gen.option(gen.int({ min: -100, max: 100 })),
    gen.bool(),
    gen.bool(),
  )
  .map(([created, pushed, archived, hidden]): Repo => ({
    name: "owner/name",
    description: null,
    topics: [],
    homepage: null,
    fork: false,
    isTemplate: false,
    createdAt: at(created),
    pushedAt: pushed === null ? null : at(pushed),
    archived,
    private: hidden,
  }));

const cursor = gen
  .int({ min: -50, max: 50 })
  .map((hours) => base + hours * 3_600_000);

propTest(
  "a candidate is public, not archived, and made or pushed after the cursor",
  property(repo, cursor, (each, since, cx) => {
    const found = candidate(each, since);

    cx.collect(found ? "found" : "left");

    const moved =
      Date.parse(each.createdAt) > since ||
      (each.pushedAt !== null && Date.parse(each.pushedAt) > since);

    expect(found).toBe(!each.private && !each.archived && moved);
  }),
);

propTest(
  "a repository can be listed only when it's public and not archived, whatever its dates",
  property(repo, (each) => {
    expect(listable(each)).toBe(!each.private && !each.archived);
  }),
);

propTest(
  "the cursor never moves back, and reaches the newest push",
  property(gen.array(repo, { maxLength: 6 }), cursor, (all, since) => {
    const next = newest(all, since);

    expect(next).toBeGreaterThanOrEqual(since);

    for (const each of all)
      if (each.pushedAt !== null)
        expect(next).toBeGreaterThanOrEqual(Date.parse(each.pushedAt));
  }),
);
