/**
 * What waits on the user, from the Inbox's own list: a thread it puts in
 * Stopped on you, Holding up work or Waiting on you (open questions, action
 * items, files to approve, a plan), and one answered but not sent. Its
 * `waiting_on_person` isn't used: it's true of every open thread an agent wrote
 * last in, a plain report too. A snoozed thread doesn't count, as the user put
 * it off, and nor does a guided review with no question, which the Inbox
 * counts nowhere and lists no differently from a walkthrough.
 */
import type { WaitingThread } from "@upkeep/api/inbox/Schema";
import { InboxThreadId, Instant } from "@upkeep/api/ids";
import { Schema } from "effect";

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

/** The window's list: every thread by section, this computer's and its linked ones'. */
export const Listing = Schema.Struct({
  sections: Schema.Array(Schema.Struct({ threads: Schema.Array(Row) })),
  machines: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
});

const asking = new Set(["stopped", "holding", "waiting"]);

/** The threads of a list that wait on the user; `door` names a thread's computer when the list doesn't. */
export const waitingIn = (
  { sections, machines = [] }: typeof Listing.Type,
  door: string,
): ReadonlyArray<WaitingThread> => {
  const names = new Map(machines.map((each) => [each.id, each.name]));

  return sections
    .flatMap((section) => section.threads)
    .filter(
      (row) =>
        (row.snoozed === undefined || row.snoozed === null) &&
        (asking.has(row.section) ||
          (row.section === "new" && row.answered_not_sent === true)),
    )
    .map((row) => ({
      thread: row.thread_id,
      computer: names.get(row.machine ?? "") ?? door,
      project: row.project.name,
      title: row.subject ?? row.thread_name ?? row.thread_id,
      questions:
        row.questions.open + row.questions.picked + (row.questions.staged ?? 0),
      stopped: row.section === "stopped" || row.questions.stopped,
      since: row.waiting_since ?? row.last_at,
    }));
};
