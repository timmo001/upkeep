/**
 * What the relay decides about a session, as properties over generated
 * sequences of snapshots: an observe is emitted exactly when the state, what
 * it waits on or the title changed, `ended` never reverts, a permission is
 * held once after a minute of waiting and not before, one whose prompt goes
 * (or whose session ends) is withdrawn once, a renamed title is put back
 * once per rename, and a turn a restart cut off is nudged and no other.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  type Decision,
  decide,
  empty,
  holdAfter,
  type Memory,
  raisedAt,
  type Seen,
} from "./watch.ts";

const ids = ["p1", "p2", "p3"] as const;

const step = gen.record({
  dt: gen.int({ min: 0, max: 40_000 }),
  perms: gen.array(gen.constantFrom(...ids), { maxLength: 3 }),
  form: gen.constantFrom(true, false),
  active: gen.constantFrom(true, false),
  title: gen.constantFrom("A", "B", "C"),
  end: gen.int({ min: 0, max: 14 }),
  restart: gen.int({ min: 0, max: 5 }),
});

const steps = gen.array(step, { minLength: 1, maxLength: 24 });

interface Frame {
  readonly at: number;
  readonly seen: Seen;
  readonly restarted: boolean;
  readonly before: Memory;
  readonly decision: Decision;
}

const play = (
  list: ReadonlyArray<{
    dt: number;
    perms: ReadonlyArray<(typeof ids)[number]>;
    form: boolean;
    active: boolean;
    title: string;
    end: number;
    restart: number;
  }>,
): ReadonlyArray<Frame> => {
  let memory: Memory = empty;
  let at = 1_000_000;
  let archived = false;
  const frames: Array<Frame> = [];

  for (const each of list) {
    at += each.dt;
    archived = archived || each.end === 0;

    const seen: Seen = {
      title: each.title,
      wanted: "A",
      archived,
      active: each.active,
      permissions: [...new Set(each.perms)].map((id) => ({
        id,
        title: `title ${id}`,
      })),
      forms: each.form ? [{ id: "f", title: "a question" }] : [],
    };

    const restarted = each.restart === 0;
    const decision = decide(memory, seen, at, restarted);
    const before = memory;

    memory = decision.memory;
    frames.push({ at, seen, restarted, before, decision });
  }

  return frames;
};

propTest(
  "a nudge comes only with a restart, to a session last seen running that isn't running or ended now",
  property(steps, (list, cx) => {
    let nudges = 0;

    for (const frame of play(list)) {
      const expected =
        frame.restarted &&
        frame.before.observed?.state === "running" &&
        !frame.seen.active &&
        frame.decision.memory.observed?.state !== "ended";

      expect(frame.decision.nudge).toBe(expected);

      if (frame.decision.nudge) nudges += 1;
    }

    cx.collect(nudges > 0 ? "nudged" : "never-nudged");
  }),
);

propTest(
  "an observe is emitted exactly when the state, what it waits on or the title changed",
  property(steps, (list, cx) => {
    const frames = play(list);

    cx.collect(
      frames.some((frame) => frame.decision.observe?.state === "waiting")
        ? "waits"
        : "no-wait",
    );

    let last: unknown;

    for (const frame of frames) {
      const now = frame.decision.memory.observed;
      const changed = JSON.stringify(now) !== JSON.stringify(last);

      expect(frame.decision.observe !== undefined).toBe(changed);

      last = now;
    }
  }),
);

propTest(
  "ended never reverts, and a session that ended waits on nothing",
  property(steps, (list) => {
    let ended = false;

    for (const frame of play(list)) {
      const state = frame.decision.memory.observed?.state;

      if (ended) expect(state).toBe("ended");

      if (state === "ended") {
        ended = true;
        expect(frame.decision.memory.observed?.until).toBeUndefined();
        expect(frame.decision.hold).toEqual([]);
      }
    }
  }),
);

propTest(
  "a permission is held once, after a minute of waiting and not before; one that goes is withdrawn once",
  property(steps, (list, cx) => {
    const runs = new Map<
      string,
      { since: number; holds: number; withdraws: number; heldAt: number }
    >();

    let holds = 0;

    for (const frame of play(list)) {
      const live = new Set(
        frame.decision.memory.observed?.state === "ended"
          ? []
          : frame.seen.permissions.map((permission) => permission.id),
      );

      for (const id of live)
        if (!runs.has(id) || runs.get(id)?.withdraws === -1)
          runs.set(id, { since: frame.at, holds: 0, withdraws: 0, heldAt: -1 });

      for (const held of frame.decision.hold) {
        const found = runs.get(held.id);

        expect(found).toBeDefined();

        if (found === undefined) continue;

        found.holds += 1;
        found.heldAt = frame.at;
        holds += 1;

        expect(frame.at - found.since).toBeGreaterThanOrEqual(holdAfter);
      }

      for (const id of frame.decision.withdraw) {
        const found = runs.get(id);

        expect(found?.holds).toBe(1);

        if (found !== undefined) found.withdraws += 1;
      }

      for (const [id, found] of runs) {
        if (live.has(id) || found.withdraws === -1) continue;

        // The prompt went: a held one is withdrawn in this very frame, and the run is over
        expect(found.withdraws).toBe(found.holds);
        found.withdraws = -1;
      }
    }

    cx.collect(holds > 0 ? "held" : "never-held");

    for (const found of runs.values()) {
      expect(found.holds).toBeLessThanOrEqual(1);

      if (found.withdraws !== -1) expect(found.withdraws).toBe(0);
    }
  }),
);

const idAt = (ms: number, counter = 7) =>
  `per_${((BigInt(ms) * 4096n + BigInt(counter)) % 2n ** 48n)
    .toString(16)
    .padStart(12, "0")}abcdef`;

propTest(
  "the time an id was made is read back from it, and no other shape of id is believed",
  property(
    gen.tuple(
      gen.int({ min: 0, max: 29 * 24 * 3_600_000 }),
      gen.int({ min: 0, max: 4095 }),
    ),
    ([age, counter]) => {
      const now = Date.parse("2026-12-20T09:00:00.000Z");

      expect(raisedAt(idAt(now - age, counter), now)).toBe(now - age);
      expect(raisedAt(idAt(now + 60_000, counter), now)).toBeUndefined();
      expect(raisedAt(idAt(now - 31 * 24 * 3_600_000), now)).toBeUndefined();
      expect(raisedAt("perm-1", now)).toBeUndefined();
    },
  ),
);

propTest(
  "a permission raised more than a minute ago is held on the first look, with nothing remembered",
  property(gen.int({ min: 0, max: 600_000 }), (age) => {
    const now = Date.parse("2026-12-20T09:00:00.000Z");
    const id = idAt(now - age);

    const seen: Seen = {
      title: "A",
      wanted: "A",
      archived: false,
      active: false,
      permissions: [
        { id, title: "run it", createdAt: raisedAt(id, now) ?? now },
      ],
      forms: [],
    };

    const decision = decide(empty, seen, now);

    expect(decision.hold.map((each) => each.id)).toEqual(
      age >= holdAfter ? [id] : [],
    );

    // A younger one is held when its minute is up, from when it was raised
    expect(
      decide(decision.memory, seen, now + Math.max(0, holdAfter - age)).hold
        .length + decision.hold.length,
    ).toBe(1);
  }),
);

propTest(
  "a renamed title is put back once per rename, and never after the end",
  property(steps, (list) => {
    let reverted: string | undefined;

    for (const frame of play(list)) {
      const ended = frame.decision.memory.observed?.state === "ended";

      if (frame.decision.retitle !== undefined) {
        expect(ended).toBe(false);
        expect(frame.decision.retitle).toBe("A");
        expect(frame.seen.title).not.toBe("A");
        // The same rename is never put back twice
        expect(frame.seen.title).not.toBe(reverted);

        reverted = frame.seen.title;
      } else if (frame.seen.title === "A" || ended) reverted = undefined;
    }
  }),
);
