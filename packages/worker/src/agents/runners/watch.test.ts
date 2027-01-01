/**
 * What the relay decides about a session, as properties over generated
 * sequences of snapshots: an observe is emitted exactly when the state, what
 * it waits on or the title changed, `ended` never reverts, a permission is
 * held on the first look that sees it and not again, one whose prompt goes
 * (or whose session ends) is withdrawn once, a renamed title is put back
 * once per rename, and a turn a restart cut off is nudged and no other.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { Option } from "effect";
import { markingOfSession, withTitle } from "./meta.ts";
import {
  activityOf,
  contextStep,
  type Decision,
  decide,
  empty,
  type Memory,
  type Seen,
  turnOver,
} from "./watch.ts";

const ids = ["p1", "p2", "p3"] as const;

const step = gen.record({
  perms: gen.array(gen.constantFrom(...ids), { maxLength: 3 }),
  form: gen.constantFrom(true, false),
  active: gen.constantFrom(true, false),
  title: gen.constantFrom("A", "B", "C"),
  end: gen.int({ min: 0, max: 14 }),
  restart: gen.int({ min: 0, max: 5 }),
});

const steps = gen.array(step, { minLength: 1, maxLength: 24 });

interface Frame {
  readonly seen: Seen;
  readonly restarted: boolean;
  readonly before: Memory;
  readonly decision: Decision;
}

const play = (
  list: ReadonlyArray<{
    perms: ReadonlyArray<(typeof ids)[number]>;
    form: boolean;
    active: boolean;
    title: string;
    end: number;
    restart: number;
  }>,
): ReadonlyArray<Frame> => {
  let memory: Memory = empty;
  let archived = false;
  const frames: Array<Frame> = [];

  for (const each of list) {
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
    const decision = decide(memory, seen, restarted);
    const before = memory;

    memory = decision.memory;
    frames.push({ seen, restarted, before, decision });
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
  "a permission is held on the first look that sees it, and not again; one that goes is withdrawn once",
  property(steps, (list, cx) => {
    let pending = new Set<string>();
    let holds = 0;

    for (const frame of play(list)) {
      const now = new Set(
        frame.decision.memory.observed?.state === "ended"
          ? []
          : frame.seen.permissions.map((permission) => permission.id),
      );

      const first = [...now].filter((id) => !pending.has(id));

      expect(new Set(frame.decision.hold.map((each) => each.id))).toEqual(
        new Set(first),
      );

      expect(new Set(frame.decision.withdraw)).toEqual(
        new Set([...pending].filter((id) => !now.has(id))),
      );

      // Held from the first look to the one that finds it gone, and nothing else is
      expect(frame.decision.memory.held).toEqual(now);

      holds += frame.decision.hold.length;
      pending = now;
    }

    cx.collect(holds > 0 ? "held" : "never-held");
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

const renames = gen.array(gen.constantFrom("Titler one", "Titler two"), {
  maxLength: 5,
});

propTest(
  "after a user rename the relay never puts the old title back, and puts the new one back after a titler rename",
  property(
    gen.record({
      title: gen.constantFrom("Mine", "Also mine"),
      titler: renames,
    }),
    ({ title, titler }, cx) => {
      // What a rename leaves in OpenCode: the title and the marking's title
      const info = {
        parentID: null,
        title,
        metadata: withTitle(
          { parentID: null, metadata: { upkeep: { key: "k", title: "Old" } } },
          title,
        ),
      };

      const wanted = Option.getOrUndefined(markingOfSession(info))?.title;

      const base: Seen = {
        title,
        wanted,
        archived: false,
        active: false,
        permissions: [],
        forms: [],
      };

      const first = decide({ ...empty, observed: undefined }, base);

      expect(first.retitle).toBeUndefined();
      expect(first.observe?.title).toBe(title);

      let memory = first.memory;

      for (const renamed of titler) {
        const next = decide(memory, { ...base, title: renamed });

        expect(next.retitle).toBe(title);
        // The server is never told the titler's title
        expect(next.observe).toBeUndefined();

        memory = next.memory;
        // OpenCode has the put-back title again before the next rename
        memory = decide(memory, base).memory;
      }

      cx.collect(titler.length > 0 ? "titled" : "untouched");
    },
  ),
);

const reading = gen.array(
  gen.record({
    active: gen.constantFrom(true, false),
    waits: gen.constantFrom(true, false),
    tool: gen.constantFrom("shell", "edit", undefined),
    pct: gen.option(gen.int({ min: 0, max: 100 }), { nil: undefined }),
  }),
  { minLength: 1, maxLength: 30 },
);

propTest(
  "the tool is told only while it runs, and the context percentage only when it moved by a step, kept when unread, and never left out once known",
  property(reading, (list, cx) => {
    let memory: Memory = empty;
    let told: number | undefined;
    let moved = 0;

    for (const each of list) {
      const seen: Seen = {
        title: "A",
        wanted: "A",
        archived: false,
        active: each.active,
        permissions: each.waits ? [{ id: "p1", title: "ls" }] : [],
        forms: [],
        ...(each.tool !== undefined && { activity: each.tool }),
        ...(each.pct !== undefined && { contextPct: each.pct }),
      };

      const next = decide(memory, seen).memory.observed;

      expect(next?.activity).toBe(
        each.active && !each.waits ? each.tool : undefined,
      );

      if (told !== undefined) expect(next?.contextPct).toBeDefined();

      if (next?.contextPct !== undefined && told !== undefined) {
        const step = Math.abs(next.contextPct - told);

        expect(step === 0 || step >= contextStep || next.contextPct === 0).toBe(
          true,
        );

        if (step > 0) moved += 1;
      }

      if (each.pct === undefined) expect(next?.contextPct).toBe(told);

      told = next?.contextPct;
      memory = decide(memory, seen).memory;
    }

    cx.collect(moved > 0 ? "moved" : "steady");
  }),
);

const message = (
  type: string,
  ...parts: ReadonlyArray<readonly [string, string]>
) => ({
  type,
  content: parts.map(([name, status]) => ({
    type: "tool",
    name,
    state: { status },
  })),
});

propTest(
  "the tool in use is the last one still running in the newest assistant message",
  property(
    gen.array(
      gen.record({
        name: gen.constantFrom("shell", "edit", "read"),
        status: gen.constantFrom("streaming", "running", "completed", "error"),
      }),
      { maxLength: 6 },
    ),
    (parts, cx) => {
      const found = activityOf([
        { type: "user", content: [] },
        message(
          "assistant",
          ...parts.map((part) => [part.name, part.status] as const),
        ),
        message("assistant", ["old", "running"]),
      ]);

      expect(found).toBe(
        parts.findLast(
          (part) => part.status === "running" || part.status === "streaming",
        )?.name,
      );

      cx.collect(found === undefined ? "none" : "some");
    },
  ),
);

propTest(
  "a turn is over at OpenCode's idle marker, or with no tool still running and, unless it was seen running, a finished answer",
  property(
    gen.record({
      kinds: gen.array(
        gen.constantFrom("idle", "user", "open", "done", "tool", "system"),
        { maxLength: 6 },
      ),
      sawRunning: gen.constantFrom(true, false),
    }),
    (given, cx) => {
      const messages = given.kinds.map((kind) => ({
        ...(kind === "tool"
          ? message("assistant", ["shell", "running"])
          : message(kind === "open" || kind === "done" ? "assistant" : kind)),
        time: kind === "done" ? { completed: 1 } : {},
      }));

      // Newest first: a system notice says nothing either way
      const newest = given.kinds.find((kind) => kind !== "system");

      const answer = given.kinds.find(
        (kind) => kind === "open" || kind === "done" || kind === "tool",
      );

      const over = turnOver(messages, given.sawRunning);

      expect(over).toBe(
        newest === "idle" ||
          (answer !== "tool" && (given.sawRunning || newest === "done")),
      );

      cx.collect(over ? "over" : "going");
    },
  ),
);

propTest(
  "a message with no assistant turn names no tool",
  property(gen.constantFrom("user", "system", "idle"), (type) => {
    expect(activityOf([message(type, ["shell", "running"])])).toBeUndefined();
  }),
);
