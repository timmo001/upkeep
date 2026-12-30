/**
 * What waits on the user, from the Inbox's own list: a thread it puts in
 * Stopped on you, Holding up work, Waiting on you (open questions, action
 * items, files to approve, a plan) or Tagged you, and one answered but not
 * sent. Its
 * `waiting_on_person` isn't used: it's true of every open thread an agent wrote
 * last in, a plain report too. A snoozed thread doesn't count, as the user put
 * it off, and nor does a guided review with no question, which the Inbox
 * counts nowhere and lists no differently from a walkthrough.
 */
import type { WaitingThread } from "@upkeep/api/inbox/Schema";
import { InboxThreadId, Instant } from "@upkeep/api/ids";
import { Option, Predicate, Schema } from "effect";

const Row = Schema.Struct({
  thread_id: InboxThreadId,
  subject: Schema.NullOr(Schema.String),
  thread_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  section: Schema.String,
  machine: Schema.optionalKey(Schema.String),
  project: Schema.Struct({ name: Schema.String }),
  questions: Schema.Struct({
    open: Schema.Int,
    picked: Schema.Int,
    stopped: Schema.Boolean,
    staged: Schema.optionalKey(Schema.Int),
  }),
  answered_not_sent: Schema.optionalKey(Schema.Boolean),
  snoozed: Schema.optionalKey(Schema.Unknown),
  waiting_since: Schema.optionalKey(Schema.NullOr(Instant)),
  last_at: Instant,
});

/** The window's list: every thread by section, this computer's and its linked ones'. Each row is read by itself, so one that doesn't fit loses only itself. */
export const Listing = Schema.Struct({
  sections: Schema.Array(
    Schema.Struct({ threads: Schema.Array(Schema.Unknown) }),
  ),
  machines: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
});

/** Where a row that doesn't fit was put, as far as it says. */
const Place = Schema.Struct({
  thread_id: Schema.optionalKey(Schema.Unknown),
  section: Schema.String,
  answered_not_sent: Schema.optionalKey(Schema.Unknown),
  snoozed: Schema.optionalKey(Schema.Unknown),
});

const Finished = Schema.Struct({
  thread_id: InboxThreadId,
  resolved_at: Instant,
});

const decodeFinished = Schema.decodeUnknownOption(Finished);
const decodeRow = Schema.decodeUnknownOption(Row);
const decodePlace = Schema.decodeUnknownOption(Place);

/** The finished threads of a list that holds them; a row without a time isn't one. */
export const finishedIn = ({ sections }: typeof Listing.Type) =>
  sections
    .flatMap((section) => section.threads)
    .flatMap((value) =>
      Option.match(decodeFinished(value), {
        onNone: () => [],
        onSome: (row) => [{ thread: row.thread_id, at: row.resolved_at }],
      }),
    );

const asking = new Set(["stopped", "holding", "waiting", "tagged"]);

/** The Inbox's sections where nothing waits, bar an unsent answer in `new`. */
const passing = new Set(["new", "sent", "quiet"]);

const putOff = ({ snoozed }: typeof Place.Type) =>
  snoozed !== undefined && snoozed !== null;

const waits = (row: typeof Place.Type) =>
  !putOff(row) &&
  (asking.has(row.section) ||
    (row.section === "new" && (row.answered_not_sent ?? false) !== false));

/**
 * The threads of a list that wait on the user; `door` names a thread's computer
 * when the list doesn't. `unread` names those that don't fit and could have
 * been waiting, and `unknown` the sections this doesn't know that hold open
 * questions: with either, the count is too low.
 */
export const waitingIn = (
  { sections, machines = [] }: typeof Listing.Type,
  door: string,
) => {
  const names = new Map(machines.map((each) => [each.id, each.name]));
  const threads: Array<WaitingThread> = [];
  const unread: Array<string> = [];
  const unknown = new Set<string>();

  for (const value of sections.flatMap((section) => section.threads)) {
    const read = decodeRow(value);

    if (Option.isNone(read)) {
      const place = decodePlace(value);

      if (Option.isNone(place) || waits(place.value))
        unread.push(
          Option.match(place, {
            onNone: () => "unnamed",
            onSome: ({ thread_id }) =>
              Predicate.isString(thread_id) ? thread_id : "unnamed",
          }),
        );

      continue;
    }

    const row = read.value;

    if (
      !asking.has(row.section) &&
      !passing.has(row.section) &&
      !putOff(row) &&
      row.questions.open > 0
    )
      unknown.add(row.section);

    if (!waits(row)) continue;

    threads.push({
      thread: row.thread_id,
      computer: names.get(row.machine ?? "") ?? door,
      project: row.project.name,
      title: row.subject ?? row.thread_name ?? row.thread_id,
      questions:
        row.questions.open + row.questions.picked + (row.questions.staged ?? 0),
      stopped: row.section === "stopped" || row.questions.stopped,
      since: row.waiting_since ?? row.last_at,
    });
  }

  return { threads, unread, unknown: [...unknown] };
};
