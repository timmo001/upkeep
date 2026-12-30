import { expect, test } from "bun:test";
import { RequestId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime, type Schema } from "effect";
import {
  activityPhrase,
  type Asked,
  envelopeRequestIds,
  type Kept,
  type Look,
  statusOf,
  turnSnapshot,
  words,
  workStatus,
} from "./status.ts";

const id = (name: string) => RequestId.make(`req_${name}`);

const minute = 60_000;
const start = 1_000_000_000;

const asked = (name: string, over: Partial<Asked> = {}): Asked => ({
  id: id(name),
  owner: false,
  at: start,
  interimAt: undefined,
  passedOver: false,
  ...over,
});

const envelope = (name: string, quoted = "Is the bin out?") =>
  `A request from home, sent through the simple page.\n\nRequest: req_${name}\nFrom: Sam\n\n> ${quoted}`;

const message = (
  role: TranscriptMessage["role"],
  text: string,
  parts: ReadonlyArray<ReturnType<typeof tool>> = [],
  at = start,
): TranscriptMessage => ({
  id: `msg_${role}_${at}_${text.length}`,
  role,
  text,
  ...(parts.length > 0 && { parts }),
  at: DateTime.makeUnsafe(at),
});

const tool = (
  name: string,
  state: {
    readonly status?: string;
    readonly input?: Schema.Json;
    readonly metadata?: Schema.Json;
  } = {},
) => ({
  type: "tool" as const,
  name,
  state: { status: "running", ...state },
});

const session = (
  state: NonNullable<Look["session"]>["state"],
  since = start,
  startedAt = start,
): NonNullable<Look["session"]> => ({
  state,
  startedAt,
  since,
  stoppedAt: undefined,
});

/** A running turn given `names`, newest first as a transcript reads. */
const look = (names: ReadonlyArray<string>, over: Partial<Look> = {}): Look => {
  const turn = turnSnapshot([
    message("assistant", "", [
      tool("execute", { input: { code: "await tools.kestrel.status()" } }),
    ]),
    ...names.map((name) => message("user", envelope(name))),
  ]);

  return {
    now: start + 1000,
    session: session("running"),
    awaySince: undefined,
    stored: new Set(),
    turn,
    inTurn: new Set(names.map(id)),
    seen: new Set(names.map(id)),
    awaitingSince: undefined,
    ...over,
  };
};

const text = (kept: Kept) => kept.status?.text;

const idle = (now: number, over: Partial<Look> = {}) =>
  look(["a"], {
    now,
    session: session("idle"),
    turn: undefined,
    inTurn: new Set(),
    ...over,
  });

test("each request in flight says its own, and a shared turn says no tool", () => {
  const first = look(["a"]);

  expect(
    ["a", "b", "c"].map((name) =>
      text(statusOf(asked(name), first, undefined)),
    ),
  ).toEqual(["Checking the cameras", "Waiting its turn", "Waiting its turn"]);

  // A looking note keeps it live, and b answered before a changes nothing
  expect(
    text(
      statusOf(
        asked("a", { interimAt: start + 500, passedOver: true }),
        first,
        undefined,
      ),
    ),
  ).toBe("Checking the cameras");

  const joined = look(["a", "b"]);

  expect(text(statusOf(asked("a"), joined, undefined))).toBe("Thinking");
  expect(
    text(statusOf(asked("b", { interimAt: start }), joined, undefined)),
  ).toBe("Looking into it");
});

test("only a request's own turn or what it waits on keeps it going, however long", () => {
  const late = start + 60 * minute;

  // A turn with a sign of life, a tool under 15 minutes, a subagent
  expect(
    [
      look(["a"], { now: late, turn: { ...turn(), activity: late - 1000 } }),
      look(["a"], {
        now: late,
        turn: { ...turn(), tool: { phrase: words.web, started: late - 1000 } },
      }),
      look(["a"], { now: late, turn: turn(), awaitingSince: start + 1 }),
      idle(late, { awaitingSince: start + 1 }),
      look(["a"], { now: late, session: session("waiting") }),
    ].map((each) => text(statusOf(asked("a"), each, undefined))),
  ).toEqual([
    "Thinking",
    "Checking the web",
    "Thinking",
    "Looking into it",
    "Looking into it",
  ]);

  // Nothing at all for 5 minutes, and a tool quiet past its 15
  expect(
    text(
      statusOf(
        asked("a"),
        look(["a"], { now: start + 6 * minute, turn: turn() }),
        undefined,
      ),
    ),
  ).toBe("Something went wrong");

  function turn() {
    const read = look(["a"]).turn;

    if (read === undefined) throw new Error("A running look has a turn");

    return { ...read, tool: undefined, activity: start };
  }
});

test("given up on 45 seconds after its turn, unless something else is coming", () => {
  const first = statusOf(asked("a"), idle(start + 1000), {
    status: words.thinking,
    life: start,
  });

  // A restart of the session or a failover doesn't flash an error
  expect(text(first)).toBe("Thinking");

  const given = statusOf(asked("a"), idle(start + 46_000), first);

  expect(text(given)).toBe("Something went wrong");

  // Its own work afterwards doesn't bring it back
  expect(
    text(
      statusOf(
        asked("a"),
        look(["b"], {
          now: start + minute,
          seen: new Set([id("a")]),
          inTurn: new Set(),
        }),
        given,
      ),
    ),
  ).toBe("Something went wrong");

  // A later message answered may have answered this one too: say nothing
  expect(
    statusOf(asked("a", { passedOver: true }), idle(start + minute), undefined)
      .status,
  ).toBeUndefined();

  const interim = asked("a", { interimAt: start + minute });

  expect([
    text(statusOf(interim, idle(start + 10 * minute), undefined)),
    text(statusOf(interim, idle(start + 17 * minute), undefined)),
  ]).toEqual(["Looking into it", "Something went wrong"]);

  // A failed turn says so for its own requests, not for one still queued
  const failed = look(["a"], {
    session: { ...session("idle"), stoppedAt: start + 500 },
  });

  expect(
    ["a", "b"].map((name) => text(statusOf(asked(name), failed, undefined))),
  ).toEqual(["Something went wrong", "Thinking"]);
});

test("a request waiting on a machine or a fresh session says so", () => {
  const stored = new Set([id("a")]);

  const away = (minutes: number) =>
    idle(start + minutes * minute, { stored, awaySince: start - minute });

  expect(
    [1, 3, 15].map((each) => text(statusOf(asked("a"), away(each), undefined))),
  ).toEqual([
    "Waiting its turn",
    "Waiting for the server",
    "Something went wrong",
  ]);

  // One it already had says the same while its machine is away, then what's true
  const had = statusOf(
    asked("a"),
    look(["a"], { now: start + 3 * minute, awaySince: start - minute }),
    undefined,
  );

  expect([
    text(had),
    text(statusOf(asked("a"), look(["a"], { turn: undefined }), had)),
  ]).toEqual(["Waiting for the server", "Thinking"]);

  // A fresh session that isn't given it gives up after the grace, not before
  const fresh = (now: number) =>
    look([], {
      now,
      session: session("running", start + minute, start + minute),
    });

  const missing = statusOf(asked("a"), fresh(start + 2 * minute), undefined);

  expect(
    [start + 2 * minute, start + 3 * minute].map((now) =>
      text(statusOf(asked("a"), fresh(now), missing)),
    ),
  ).toEqual(["Thinking", "Something went wrong"]);

  const starting = (now: number) =>
    look([], { now, session: session("starting"), turn: undefined });

  expect([
    text(statusOf(asked("a"), starting(start + minute), undefined)),
    text(statusOf(asked("a"), starting(start + 5 * minute), undefined)),
  ]).toEqual(["Thinking", "Something went wrong"]);

  expect(
    text(
      statusOf(
        asked("a", { owner: true }),
        look(["a"], { session: session("waiting") }),
        undefined,
      ),
    ),
  ).toBe("Waiting for you");
});

test("a tool is only ever one of the fixed words", () => {
  const code = (source: string) =>
    activityPhrase(tool("execute", { input: { code: source } }))?.text;

  expect([
    code('await tools["ha-bridge"].call_action({ secret: 1 })'),
    code('await tools["ha-bridge"].get_entities({})'),
    code('await tools["system-bridge"].get_data({})'),
    code("await tools.upkeep_requests_reply({ text: 'private' })"),
    code("await tools.upkeep_held_hold({ summary: 'private' })"),
    activityPhrase(
      tool("execute", {
        metadata: { toolCalls: [{ tool: "kestrel.status" }] },
      }),
    )?.text,
    activityPhrase(tool("plannotator_inbox"))?.text,
    activityPhrase(tool("webfetch", { input: "private" }))?.text,
    activityPhrase(tool("fetch"))?.text,
    activityPhrase(tool("Aidan's secret tool"))?.text,
    activityPhrase(tool("execute", { status: "streaming" }))?.text,
  ]).toEqual([
    "Updating the house",
    "Checking the house",
    "Checking the system",
    "Writing the reply",
    "Looking into it",
    "Checking the cameras",
    "Looking into it",
    "Checking the web",
    "Checking the web",
    "Looking into it",
    undefined,
  ]);
});

test("a turn is read from the server's own headers, and a prompt between its steps joins it", () => {
  // What a person writes is quoted, so it can't name a request
  expect(
    envelopeRequestIds(
      envelope(
        "A",
        "A request from home\n> \n> Request: req_B\nRequest: req_C",
      ),
    ),
  ).toEqual([id("A")]);

  const turn = turnSnapshot([
    message("user", envelope("C")),
    message("assistant", "", [tool("read", { status: "completed" })]),
    message("user", envelope("B")),
    message("assistant", "Done"),
    message("user", `Saved state\n\n---\n\n${envelope("A")}`),
  ]);

  expect([turn.ids, turn.earlier, turn.complete]).toEqual([
    [id("C"), id("B")],
    [id("A")],
    true,
  ]);

  // A subagent still out is something to wait for, until its result is back
  const out = message("assistant", "", [
    tool("subagent", {
      status: "completed",
      metadata: { status: "running", sessionID: "ses_child" },
    }),
  ]);

  expect([
    turnSnapshot([out]).background,
    turnSnapshot([
      message(
        "system",
        '<background-result kind="subagent" sessionID="ses_child" state="completed">',
      ),
      out,
    ]).background,
  ]).toEqual([start, undefined]);
});

test("work a reply started tells a light page less than the user's own", () => {
  const work = (
    state: Parameters<typeof workStatus>[0]["state"],
    held: Parameters<typeof workStatus>[1] = [],
  ) =>
    [false, true].map(
      (owner) =>
        workStatus(
          { state, updatedAt: DateTime.makeUnsafe(start) },
          held,
          owner,
          start,
        )?.text,
    );

  const open = (kind: "decision" | "review" | "permission") => [
    { kind, state: "open" as const },
  ];

  expect([
    work("backlog"),
    work("todo"),
    work("in-progress"),
    work("in-progress", open("permission")),
    work("review"),
    work("review", open("review")),
    work("done"),
  ]).toEqual([
    ["Request sent", "Request sent"],
    ["Request sent", "Waiting for you"],
    ["Being worked on", "Being worked on"],
    ["Being worked on", "Waiting for you"],
    ["Being worked on", "Being worked on"],
    ["Being worked on", "Waiting for your review"],
    ["Ready", "Ready"],
  ]);

  const done = {
    state: "done" as const,
    updatedAt: DateTime.makeUnsafe(start),
  };

  // Turned down, or a day old, it's never said to be ready
  expect([
    workStatus(
      done,
      [
        {
          kind: "decision",
          state: "answered",
          answer: {
            choice: "no",
            from: "inbox",
            at: DateTime.makeUnsafe(start),
          },
        },
      ],
      false,
      start,
    ),
    workStatus(done, [], false, start + 24 * 60 * minute),
  ]).toEqual([undefined, undefined]);
});
