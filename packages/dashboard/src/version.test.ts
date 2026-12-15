/**
 * Tests the version drawer's reading of a build: the commit a version names,
 * and each of Upkeep's commits placed against the running one, newer ones not
 * live yet, whatever order they arrive in.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Domain } from "@upkeep/api";
import { commitOf, placeCommits } from "./version.ts";

/** A full SHA whose first seven characters differ for each `n` below 256. */
const shaFor = (n: number) => n.toString(16).padStart(2, "0").repeat(20);

const commitAt = (n: number): Domain.TimelineItem => ({
  id: `commit:timmo001/upkeep@${shaFor(n)}`,
  kind: "commit",
  action: "committed",
  repo: "timmo001/upkeep",
  actor: null,
  at: n * 1000,
  title: `Commit ${n}`,
  url: `https://github.com/timmo001/upkeep/commit/${shaFor(n)}`,
  subject: null,
});

describe("commitOf", () => {
  test("reads the commit an upkeep-git version names", () => {
    expect(commitOf("0.0.0.r741.g31886aa-1")).toBe("31886aa");
    expect(commitOf("0.0.0.r741.g31886aa")).toBe("31886aa");
    expect(commitOf("dev")).toBeNull();
    expect(commitOf("0.42.0")).toBeNull();
  });
});

describe("placeCommits", () => {
  propTest(
    "commits newer than the running one are pending, older ones live",
    property(
      gen.int({ min: 1, max: 12 }),
      gen.int({ min: 0, max: 12 }),
      gen.constantFrom(true, false),
      (count, pick, reversed) => {
        const ns = Array.from({ length: count }, (_, i) => i + 1);
        const items = (reversed ? [...ns].reverse() : ns).map(commitAt);
        const running = pick < count ? shaFor(pick + 1).slice(0, 7) : null;
        const { commits, found } = placeCommits(items, running);

        expect(commits.map((commit) => commit.at)).toEqual(
          [...ns].reverse().map((n) => n * 1000),
        );
        expect(found).toBe(running !== null);

        for (const commit of commits) {
          const n = commit.at / 1000;

          expect(commit.place).toBe(
            running === null
              ? "live"
              : n === pick + 1
                ? "running"
                : n > pick + 1
                  ? "pending"
                  : "live",
          );
        }
      },
    ),
  );
});
