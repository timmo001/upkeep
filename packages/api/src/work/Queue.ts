/**
 * The work as a queue: every open piece of work, and what was done in the last
 * day, each with the group the server picked from facts and why, as data. The
 * first group that fits wins, in `Group`'s order, and nothing an agent writes
 * moves a row past a fact. The server implements it in `server/src/work/`.
 */
import { Context, type Effect, Schema, type Stream } from "effect";
import {
  CoordinatorId,
  HeldId,
  InboxThreadId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "../ids.ts";
import { Section } from "../pull-requests.ts";
import { RunState } from "../runs/Schema.ts";
import { Role, SessionState } from "../sessions/Schema.ts";
import { Work } from "./Schema.ts";

export const groups = [
  "waiting-on-you",
  "working",
  "waiting",
  "queued",
  "nobody",
  "backlog",
  "done",
] as const;

export const Group = Schema.Literals(groups);

export type Group = typeof Group.Type;

/** The group the reason puts a row in, and since when it has held. */
const reason = {
  group: Group,
  since: Instant,
};

export const Reason = Schema.TaggedUnion({
  /** Something open in Decisions names it. */
  Held: { ...reason, held: HeldId, title: Schema.String },
  /** Its worker is waiting on the user. */
  WorkerAsks: { ...reason, session: SessionId, role: Role },
  /** Its Inbox thread waits on the user. */
  Thread: {
    ...reason,
    thread: InboxThreadId,
    computer: Schema.String,
    questions: Schema.Int,
    stopped: Schema.Boolean,
  },
  /** Its pull request needs the user (`waiting-on-you`), or waits on others (`waiting`). */
  PullRequest: {
    ...reason,
    repo: RepoSlug,
    number: Schema.Int,
    url: Schema.String,
    section: Section,
  },
  Worker: { ...reason, session: SessionId, role: Role, state: SessionState },
  /** An open run linked to it: going (`working`), or queued or deferred (`waiting`). */
  Run: {
    ...reason,
    run: RunId,
    automation: Schema.String,
    state: RunState,
    /** The step it's on, as the worker reports it. */
    step: Schema.optionalKey(Schema.String),
    /** Set when the only machine that may claim it is away. */
    away: Schema.optionalKey(MachineId),
  },
  /** A worker waits for room on a machine (`queued`), or its machine is away. */
  Machine: {
    ...reason,
    session: SessionId,
    machine: MachineId,
    queued: Schema.Boolean,
  },
  Shepherd: {
    ...reason,
    repo: RepoSlug,
    number: Schema.Int,
    state: Schema.String,
  },
  /** Open work links to it with `blocks`. */
  Blocked: { ...reason, work: WorkId, title: Schema.String },
  /** Its written line has a date still ahead. */
  Until: { ...reason, until: Instant },
});

export type Reason = typeof Reason.Type;

/** A worker on a row, a run's agents included; coordinators aren't listed. */
export const Agent = Schema.Struct({
  session: SessionId,
  title: Schema.String,
  role: Role,
  state: SessionState,
  machine: MachineId,
  activity: Schema.optionalKey(Schema.String),
  queued: Schema.optionalKey(Schema.Boolean),
  since: Instant,
});

export interface Agent extends Schema.Schema.Type<typeof Agent> {}

export const Row = Schema.Struct({
  work: Work,
  group: Group,
  /** The first is why it's in its group; the rest also hold. Empty for a row its state alone placed. */
  reasons: Schema.Array(Reason),
  on: Schema.Array(Agent),
  since: Instant,
  /** The Inbox thread, pull request and session to open. */
  thread: Schema.optionalKey(InboxThreadId),
  /** The full address of the Inbox that holds `thread`, when another device can open it. */
  inboxUrl: Schema.optionalKey(Schema.String),
  pull: Schema.optionalKey(
    Schema.Struct({ repo: RepoSlug, number: Schema.Int }),
  ),
  session: Schema.optionalKey(SessionId),
  /** When its Inbox thread was finished, while it isn't waiting. */
  threadDone: Schema.optionalKey(Instant),
  /** Which coordinator's agent wrote `work.status`, when that's known. */
  saidBy: Schema.optionalKey(CoordinatorId),
});

export interface Row extends Schema.Schema.Type<typeof Row> {}

export const Queue = Schema.Struct({
  /** In display order: by group, then by place. */
  rows: Schema.Array(Row),
  counts: Schema.Struct({
    "waiting-on-you": Schema.Int,
    working: Schema.Int,
    waiting: Schema.Int,
    queued: Schema.Int,
    nobody: Schema.Int,
    backlog: Schema.Int,
    done: Schema.Int,
  }),
  /** `unknown` with no Inbox list from the last two minutes: no thread then counts as waiting. */
  inbox: Schema.Literals(["seen", "unknown"]),
  at: Instant,
});

export interface Queue extends Schema.Schema.Type<typeof Queue> {}

/** The numbers of the queue's one line. */
export const Counts = Schema.Struct({
  waiting: Schema.Int,
  working: Schema.Int,
  queued: Schema.Int,
});

export interface Counts extends Schema.Schema.Type<typeof Counts> {}

/** One coordinator's numbers: its rows waiting on the user, being worked on and queued. */
export const countsOf = (
  rows: ReadonlyArray<{
    readonly group: Group;
    readonly work: Pick<Work, "coordinator">;
  }>,
  coordinator: CoordinatorId,
): Counts => {
  const count = (group: Group) =>
    rows.filter(
      (row) => row.work.coordinator === coordinator && row.group === group,
    ).length;

  return {
    waiting: count("waiting-on-you"),
    working: count("working"),
    queued: count("queued"),
  };
};

export class Service extends Context.Service<
  Service,
  {
    readonly queue: () => Effect.Effect<Queue>;
    /** One coordinator's numbers now, then each time one differs. */
    readonly counts: (coordinator: CoordinatorId) => Stream.Stream<Counts>;
  }
>()("@upkeep/api/work/Queue") {}
