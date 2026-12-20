/**
 * The checkpoint rule's property tests: it never fires while the coordinator
 * is busy, a subagent runs, a checkpoint is pending (unless expired) or the
 * last one was within ten minutes; it needs a work item done after the cut
 * with nothing live or held on it; and any other item can't stop it.
 */
import { expect } from "bun:test";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  checkpointDue,
  type CheckpointFacts,
  checkpointExpiry,
  checkpointSpacing,
  type Finished,
} from "./checkpoint.ts";

const minute = 60_000;

const now = 100 * 60 * minute;

const finished: Gen<Finished> = gen
  .record({
    ago: gen.int({ min: -5, max: 200 }),
    live: gen.int({ min: 0, max: 2 }),
    held: gen.int({ min: 0, max: 2 }),
  })
  .map(({ ago, live, held }) => ({ doneAt: now - ago * minute, live, held }));

const facts: Gen<CheckpointFacts> = gen
  .record({
    idle: gen.bool(),
    runningBelow: gen.bool(),
    pending: gen.option(gen.int({ min: 0, max: 30 })),
    last: gen.option(gen.int({ min: 0, max: 30 })),
    since: gen.int({ min: 0, max: 200 }),
    finished: gen.array(finished, { maxLength: 4 }),
  })
  .map((each) => ({
    now,
    idle: each.idle,
    runningBelow: each.runningBelow,
    pendingAt: each.pending === null ? undefined : now - each.pending * minute,
    lastAt: each.last === null ? undefined : now - each.last * minute,
    since: now - each.since * minute,
    finished: each.finished,
  }));

const clear = (work: Finished, facts: CheckpointFacts) =>
  work.doneAt > facts.since && work.live === 0 && work.held === 0;

propTest(
  "a checkpoint is due only when idle, with nothing running below, none pending, spaced, and a clear finished item",
  property(facts, (given) => {
    const due = checkpointDue(given);

    const pending =
      given.pendingAt !== undefined &&
      given.now - given.pendingAt < checkpointExpiry;

    const spaced =
      given.lastAt === undefined ||
      given.now - given.lastAt > checkpointSpacing;

    expect(due).toBe(
      given.idle &&
        !given.runningBelow &&
        !pending &&
        spaced &&
        given.finished.some((work) => clear(work, given)),
    );
  }),
);

propTest(
  "a finished item with something live or held on it never makes a checkpoint due alone",
  property(facts, gen.int({ min: 1, max: 2 }), (given, hanging) => {
    const only = given.finished.map((work) => ({
      ...work,
      live: hanging,
    }));

    expect(checkpointDue({ ...given, finished: only })).toBe(false);
  }),
);

propTest(
  "another finished item never stops a due checkpoint",
  property(facts, finished, (given, extra) => {
    if (!checkpointDue(given)) return;

    expect(
      checkpointDue({ ...given, finished: [...given.finished, extra] }),
    ).toBe(true);
  }),
);
