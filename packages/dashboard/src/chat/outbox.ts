/**
 * The composer's outbox, kept apart from the element so it can be
 * property-tested: messages he sent that haven't reached the transcript yet.
 * Each shows as a pending bubble from the moment he presses Send, goes out
 * one at a time per coordinator in the order he wrote them, and stays until
 * the transcript shows it, so a quick second Enter is never dropped and never
 * runs into the first. A send that fails stays too, with its error, and holds
 * the ones behind it (nothing is sent out of order) until it is retried or
 * taken back into the box. What is still here when the page closes comes back
 * as unsent, since the server has no way to say whether it went.
 */
import { Option, Schema } from "effect";
import type { Json } from "@upkeep/api/ids";

const Status = Schema.Literals(["queued", "sending", "sent", "failed"]);

export type Status = typeof Status.Type;

export const Entry = Schema.Struct({
  /** The say key: sending the same entry again sends it once. */
  key: Schema.String,
  /** The coordinator it is addressed to. */
  scope: Schema.String,
  text: Schema.String,
  at: Schema.Number,
  /** How many user messages with this text the transcript had, counting the entries ahead of it, when it was written. */
  seen: Schema.Number,
  status: Status,
  error: Schema.optional(Schema.String),
});

export interface Entry extends Schema.Schema.Type<typeof Entry> {}

const Entries = Schema.Array(Entry);

/** How long a sent message may wait to show in the transcript before its bubble goes. */
export const sentGrace = 120_000;

/** What the transcript holds of what he wrote: the user messages' texts, trimmed. */
const count = (users: ReadonlyArray<string>, text: string) =>
  users.filter((each) => each === text).length;

/** A message just written, queued behind the ones already waiting for this coordinator. */
export const enqueue = (
  entries: ReadonlyArray<Entry>,
  add: {
    readonly key: string;
    readonly scope: string;
    readonly text: string;
    readonly at: number;
    /** The transcript's user messages, trimmed. */
    readonly users: ReadonlyArray<string>;
  },
): ReadonlyArray<Entry> => {
  const text = add.text.trim();

  const ahead = entries.filter(
    (each) => each.scope === add.scope && each.text === text,
  ).length;

  return [
    ...entries,
    {
      key: add.key,
      scope: add.scope,
      text,
      at: add.at,
      seen: count(add.users, text) + ahead,
      status: "queued",
    },
  ];
};

/** The next entry to send for a coordinator: the oldest one not yet sent, if it is queued; none while it is on its way or failed. */
export const next = (entries: ReadonlyArray<Entry>, scope: string) => {
  const waiting = entries.find(
    (each) => each.scope === scope && each.status !== "sent",
  );

  return waiting?.status === "queued" ? waiting : undefined;
};

const withStatus = (each: Entry, status: Status, error?: string): Entry => ({
  key: each.key,
  scope: each.scope,
  text: each.text,
  at: each.at,
  seen: each.seen,
  status,
  error,
});

/** Retrying a failed message queues it and the failed ones behind it, so they go out in their order. */
export const retried = (entries: ReadonlyArray<Entry>, key: string) => {
  const at = entries.findIndex((each) => each.key === key);
  const scope = entries[at]?.scope;

  return at === -1
    ? entries
    : entries.map((each, index) =>
        index >= at && each.scope === scope && each.status === "failed"
          ? withStatus(each, "queued")
          : each,
      );
};

export const mark = (
  entries: ReadonlyArray<Entry>,
  key: string,
  status: Status,
  error?: string,
): ReadonlyArray<Entry> =>
  entries.map((each) =>
    each.key === key ? withStatus(each, status, error) : each,
  );

export const remove = (entries: ReadonlyArray<Entry>, key: string) =>
  entries.filter((each) => each.key !== key);

/**
 * Sent messages the transcript now shows, or has not shown for too long, are
 * done with. Only the coordinator whose transcript is open can show them, so
 * the others' wait out the time.
 */
export const settle = (
  entries: ReadonlyArray<Entry>,
  scope: string,
  users: ReadonlyArray<string>,
  now: number,
) =>
  entries.filter(
    (each) =>
      each.status !== "sent" ||
      (now - each.at < sentGrace &&
        (each.scope !== scope || count(users, each.text) <= each.seen)),
  );

export const pending = (entries: ReadonlyArray<Entry>, scope: string) =>
  entries.filter((each) => each.scope === scope);

/** What the entries are kept as: only what hasn't been seen is worth keeping, and none of it is known to have gone. */
export const encode = (entries: ReadonlyArray<Entry>) =>
  entries.flatMap((each) =>
    each.status === "sent"
      ? []
      : [
          {
            key: each.key,
            scope: each.scope,
            text: each.text,
            at: each.at,
            seen: each.seen,
            status: "failed" as const,
          },
        ],
  );

export const decode = (stored: Json | undefined): ReadonlyArray<Entry> =>
  Option.getOrElse(Schema.decodeUnknownOption(Entries)(stored), () => []).map(
    (each) => ({
      key: each.key,
      scope: each.scope,
      text: each.text,
      at: each.at,
      seen: each.seen,
      status: "failed" as const,
      error: "Not confirmed sent before the page closed.",
    }),
  );
