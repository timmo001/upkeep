/**
 * The sweep's decision as properties: a kept worktree is never removed
 * before its `until`, nothing a running scope holds is removed, and a mirror
 * goes only when it's old and has no worktree left.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  decide,
  type ListedMirror,
  type ListedWorktree,
  mirrorMaxAge,
  worktreeMaxAge,
} from "./sweep.ts";

const now = Date.parse("2026-12-18T12:00:00Z");
const hour = 60 * 60 * 1000;
const mirrorPaths = ["/m/a.git", "/m/b.git", "/m/c.git"] as const;

const worktrees = gen
  .array(
    gen.record({
      age: gen.int({ min: 0, max: 72 }),
      until: gen.option(gen.int({ min: -30, max: 30 }), { nil: undefined }),
      open: gen.bool(),
      mirror: gen.constantFrom(...mirrorPaths),
    }),
    { maxLength: 10 },
  )
  .map((each) =>
    each.map((made, index): ListedWorktree => ({
      path: `/w/${index}`,
      mirror: made.mirror,
      created: now - made.age * hour,
      ...(made.until !== undefined && { until: now + made.until * hour }),
      open: made.open,
    })),
  );

const mirrors = gen
  .array(gen.int({ min: 0, max: 60 }), { maxLength: 3 })
  .map((days) =>
    days.map((age, index): ListedMirror => ({
      path: mirrorPaths[index] ?? "/m/z.git",
      used: now - age * 24 * hour,
    })),
  );

propTest(
  "a kept worktree stays until its until, and nothing a scope holds is removed",
  property(worktrees, mirrors, (listed, found, cx) => {
    const removed = new Set(decide(now, listed, found).worktrees);

    cx.collect(removed.size === 0 ? "nothing removed" : "some removed");

    for (const each of listed) {
      if (each.open) expect(removed.has(each.path)).toBe(false);
      else if (each.until !== undefined)
        expect(removed.has(each.path)).toBe(now > each.until);
      else
        expect(removed.has(each.path)).toBe(
          now - each.created > worktreeMaxAge,
        );
    }
  }),
);

propTest(
  "a mirror goes only when it is old and none of its worktrees is left",
  property(worktrees, mirrors, (listed, found, cx) => {
    const gone = decide(now, listed, found);
    const removed = new Set(gone.worktrees);

    cx.collect(gone.mirrors.length === 0 ? "none" : "some");

    for (const each of found) {
      const survivors = listed.filter(
        (other) => other.mirror === each.path && !removed.has(other.path),
      );

      expect(gone.mirrors.includes(each.path)).toBe(
        now - each.used > mirrorMaxAge && survivors.length === 0,
      );
    }
  }),
);
