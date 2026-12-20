/**
 * What `wiki-filing` picks: the oldest queued proposals that can land
 * together, so one page with many queued rows lands one a run and never holds
 * up the pages behind it.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import { nextLanding } from "@upkeep/api/wiki/landing";
import type { Proposal } from "@upkeep/api/wiki/Schema";
import { expect, test } from "bun:test";
import { DateTime, type Types } from "effect";
import { oldestQueued } from "./filing.ts";

const proposalOf = (
  id: string,
  path: string,
  heading: string | undefined,
  state: Proposal["state"] = "queued",
  minute = 0,
  kind: Proposal["kind"] = "fix",
): Proposal => {
  const made: Types.Mutable<Proposal> = {
    id,
    path: WikiPath.make(path),
    kind,
    text: "text",
    why: "it changed",
    by: { coordinator: CoordinatorId.make("machines") },
    state,
    at: DateTime.makeUnsafe(minute * 60_000),
  };

  if (heading !== undefined) made.heading = heading;

  return made;
};

test("one page with many queued rows for an entry doesn't fill the batch ahead of the other pages", () => {
  const crowded = Array.from({ length: 12 }, (_, at) =>
    proposalOf(`a${at}`, "repos/a", "Notes", "queued", at),
  );

  const others = ["repos/b", "repos/c", "sources/d"].map((path, at) =>
    proposalOf(`o${at}`, path, "Notes", "queued", 20 + at),
  );

  expect(oldestQueued([...others, ...crowded], 10).map((p) => p.id)).toEqual([
    "a0",
    "o0",
    "o1",
    "o2",
  ]);
});

const proposalsOf = gen
  .array(
    gen.record({
      path: gen.constantFrom("a", "b", "c", "d"),
      kind: gen.constantFrom("fix", "decision", "new-page"),
      heading: gen.constantFrom(undefined, "Alpha", "### Alpha", "Beta"),
      state: gen.constantFrom("queued", "queued", "held", "landed"),
      minute: gen.int({ min: 0, max: 5 }),
    }),
    { minLength: 0, maxLength: 14 },
  )
  .map((rows) =>
    rows.map((row, at) =>
      proposalOf(
        `p${at}`,
        row.path,
        row.heading,
        row.state,
        row.minute,
        row.kind,
      ),
    ),
  );

propTest(
  "the pick is queued rows that can land together, at most the batch, the oldest first",
  property(proposalsOf, gen.int({ min: 1, max: 6 }), (proposals, batch, cx) => {
    const picked = oldestQueued(proposals, batch);
    const queued = proposals.filter((p) => p.state === "queued");

    cx.collect(picked.length < queued.length ? "left some" : "took all");

    expect(picked.length).toBeLessThanOrEqual(batch);
    expect(picked.every((p) => p.state === "queued")).toBe(true);
    expect(nextLanding(picked)).toEqual(picked);

    const times = picked.map((p) => DateTime.toEpochMillis(p.at));

    // Oldest first overall, so a row never lands ahead of an older one for its page
    for (const path of ["a", "b", "c", "d"]) {
      const ofPage = (rows: ReadonlyArray<Proposal>) =>
        rows.flatMap((p) => (p.path === path ? [p.id] : []));

      const wanted = ofPage(
        queued.toSorted(
          (x, y) =>
            DateTime.toEpochMillis(x.at) - DateTime.toEpochMillis(y.at) ||
            x.id.localeCompare(y.id),
        ),
      );

      expect(ofPage(picked)).toEqual(wanted.slice(0, ofPage(picked).length));
    }

    expect(times).toEqual(times.toSorted((x, y) => x - y));
  }).cover("left some", 10),
);
