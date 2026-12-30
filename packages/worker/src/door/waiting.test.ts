/** Which of the Inbox's threads wait on the user, read from its list. */
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { finishedIn, Listing, waitingIn } from "./waiting.ts";

const row = (
  id: string,
  section: string,
  extra: Readonly<Record<string, Schema.Json>> = {},
) => ({
  thread_id: id,
  subject: id,
  section,
  machine: "ibx_self",
  project: { name: "upkeep" },
  questions: { open: 0, picked: 0, stopped: false },
  waiting_on_person: true,
  waiting_since: null,
  last_at: "2026-12-30T12:00:00.000Z",
  ...extra,
});

const asked = (open: number, picked = 0) => ({
  questions: { open, picked, stopped: false },
});

test("a thread waits by where the Inbox puts it, not by `waiting_on_person`", () => {
  const list = Schema.decodeUnknownSync(Listing)({
    machines: [
      { id: "ibx_self", name: "station" },
      { id: "ibx_lap", name: "laptop" },
    ],
    sections: [
      {
        threads: [
          row("stopped", "stopped", asked(1)),
          row("linked", "waiting", { ...asked(2), machine: "ibx_lap" }),
          row("plan", "waiting"),
          row("unsent", "new", { ...asked(0, 2), answered_not_sent: true }),
          row("report", "quiet"),
          row("news", "new"),
          row("reasked", "sent", asked(1)),
          row("tagged", "tagged"),
          row("snoozed", "waiting", {
            ...asked(1),
            snoozed: { until: "2026-12-31T00:00:00Z" },
          }),
        ],
      },
    ],
  });

  expect(
    waitingIn(list, "desk").threads.map(
      ({ thread, computer, questions, stopped }) =>
        `${thread} ${computer} ${questions}${stopped ? " stopped" : ""}`,
    ),
  ).toEqual([
    "stopped station 1 stopped",
    "linked laptop 2",
    "plan station 0",
    "unsent station 2",
    "tagged station 0",
  ]);
});

test("a finished thread is listed by when it was, and a row without a time isn't one", () => {
  const list = Schema.decodeUnknownSync(Listing)({
    sections: [
      {
        threads: [
          row("done", "quiet", { resolved_at: "2026-12-30T12:00:00.000Z" }),
          row("open", "quiet", { resolved_at: null }),
          row("bare", "quiet"),
          "nothing",
        ],
      },
    ],
  });

  expect(finishedIn(list).map(({ thread }) => String(thread))).toEqual([
    "done",
  ]);
});

test("a row that doesn't fit loses only itself, and is named when it could have been waiting, as is an unknown section with open questions", () => {
  const list = Schema.decodeUnknownSync(Listing)({
    sections: [
      {
        threads: [
          row("good", "waiting", asked(2)),
          row("archived", "quiet", { project: null }),
          row("odd", "waiting", { project: null }),
          row("half", "new", { answered_not_sent: true, last_at: "then" }),
          row("off", "waiting", {
            project: null,
            snoozed: { until: "2026-12-31T00:00:00Z" },
          }),
          "nothing",
          row("approve", "approvals", asked(1)),
          row("again", "approvals", asked(3)),
          row("idle", "elsewhere"),
        ],
      },
    ],
  });

  const { threads, unread, unknown } = waitingIn(list, "desk");

  expect(threads.map(({ thread }) => String(thread))).toEqual(["good"]);
  expect(unread).toEqual(["odd", "half", "unnamed"]);
  expect(unknown).toEqual(["approvals"]);
});
