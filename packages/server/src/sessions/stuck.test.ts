/**
 * When a session has stalled, as properties: a starting session is stalled
 * exactly when it has been starting for `startingStuckAfter`, a running one
 * exactly when its newest activity (or, with none read, when it was first
 * seen) is at least `runningStuckAfter` old, one waiting on a permission
 * exactly when it has waited `waitingStuckAfter`, and nothing else ever is;
 * and the activity of a message is never older than the message.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime, Duration } from "effect";
import {
  activityOf,
  asksYou,
  endingOf,
  lastDoing,
  runningStuckAfter,
  stallOf,
  startingStuckAfter,
  waitingStuckAfter,
} from "./stuck.ts";

const minute = 60_000;
const start = Date.parse("2026-03-10T12:00:00Z");

const waits = gen.constantFrom(
  "permission: run ls",
  "question: which one?",
  undefined,
);

const state = gen.constantFrom(
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
  "ended",
);

propTest(
  "a session is stalled exactly when it has been quiet or waiting long enough, and only a running or permission-waiting one",
  property(
    state,
    waits,
    gen.int({ min: 0, max: 90 }),
    gen.int({ min: 0, max: 90 }),
    gen.constantFrom(true, false),
    (given, wait, quiet, since, read) => {
      const now = start + 100 * minute;

      const stall = stallOf({
        state: given,
        until: wait ?? null,
        now,
        since: now - since * minute,
        activity: read ? now - quiet * minute : undefined,
      });

      const running =
        given === "running" &&
        (read ? quiet : since) * minute >= Duration.toMillis(runningStuckAfter);

      const starting =
        given === "starting" &&
        since * minute >= Duration.toMillis(startingStuckAfter);

      const waiting =
        given === "waiting" &&
        wait?.startsWith("permission") === true &&
        since * minute >= Duration.toMillis(waitingStuckAfter);

      expect(stall?.kind).toBe(
        running
          ? "running"
          : starting
            ? "starting"
            : waiting
              ? "waiting"
              : undefined,
      );
    },
  ),
);

propTest(
  "a message's activity is its newest time, never before the message, and what it was doing is always a line",
  property(
    gen.int({ min: 0, max: 1_000_000 }),
    gen.array(gen.int({ min: 0, max: 2_000_000 }), { maxLength: 4 }),
    (at, times) => {
      const message = {
        id: "m",
        role: "assistant" as const,
        text: "",
        parts: times.map((time) => ({
          type: "tool",
          name: "shell",
          state: { status: "running" },
          time: { created: start + time },
        })),
        at: DateTime.makeUnsafe(start + at),
      };

      expect(activityOf(message)).toBe(
        Math.max(start + at, ...times.map((time) => start + time)),
      );
      expect(lastDoing(message)).not.toContain("\n");
    },
  ),
);

const closing = gen.constantFrom(
  "Waiting on background checks.",
  "Still running the suite, will check back.",
  "Standing by for CI.",
  "Awaiting your reply.",
);

const finished = gen.constantFrom(
  "All done: tests pass and it is pushed.",
  "Fixed, committed and pushed as abc123.",
  "Nothing to change.",
);

const said = (text: string) => ({
  id: "m",
  role: "assistant" as const,
  text,
  parts: [],
  at: DateTime.makeUnsafe(start),
});

propTest(
  "a turn that closes by saying it is waiting is waiting, never a report or a stop, however much comes before, and a finished one is a report",
  property(finished, closing, (done, waiting) => {
    expect(endingOf(said(done))).toBe("report");
    expect(endingOf(said(`${done} ${waiting}`))).toBe("waiting");
    expect(endingOf(said(`${waiting} ${"x".repeat(400)} ${done}`))).toBe(
      "report",
    );
  }),
);

propTest(
  "a turn with no text, a person's last message or an unfinished tool call is stopped, not waiting",
  property(finished, gen.constantFrom("running", "pending"), (done, status) => {
    expect(endingOf(undefined)).toBe("stopped");
    expect(endingOf(said(""))).toBe("stopped");
    expect(endingOf({ ...said(done), role: "user" as const })).toBe("stopped");
    expect(
      endingOf({
        ...said(done),
        parts: [{ type: "tool", name: "shell", state: { status } }],
      }),
    ).toBe("stopped");
  }),
);

const asks = gen.constantFrom(
  "Which branch should I use?",
  "I need the token before I can go on.",
  "Need you to approve the deploy.",
  "Tell me which one you prefer.",
);

propTest(
  "a message asks the coordinator something only when its last 300 characters do",
  property(finished, asks, (done, ask) => {
    expect(asksYou(done)).toBe(false);
    expect(asksYou(`${done} ${ask}`)).toBe(true);
    expect(asksYou(`${ask} ${"x".repeat(400)} ${done}`)).toBe(false);
  }),
);
