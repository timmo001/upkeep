/**
 * The live view's shapes: who is running, on what, why, and why still
 * there, for every session, run and check. A summary for him, the detail for
 * agents. It's built from Sessions, Runs and Checks; Live owns no table of
 * its own beyond what it derives.
 */
import { Schema } from "effect";
import {
  AutomationId,
  CheckId,
  CoordinatorId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "../ids.ts";
import { ContextPct } from "../sessions/Schema.ts";

const common = {
  coordinator: CoordinatorId,
  work: Schema.optionalKey(WorkId),
  machine: Schema.optionalKey(MachineId),
  /** Why it's running, in a line. */
  why: Schema.String,
  /** Why it's still there, such as "waiting on CI" or "asked you at 14:02". */
  until: Schema.optionalKey(Schema.String),
  since: Instant,
};

export const LiveItem = Schema.TaggedUnion({
  Session: {
    ...common,
    session: SessionId,
    title: Schema.String,
    role: Schema.String,
    state: Schema.String,
    parent: Schema.optionalKey(SessionId),
    /** The tool or step it's on now (release-17: 3b). */
    activity: Schema.optionalKey(Schema.String),
    contextPct: Schema.optionalKey(ContextPct),
    /** When it entered its current state. */
    stateSince: Schema.optionalKey(Instant),
    /** Its last turn failed and nothing carried it on. */
    stopped: Schema.optionalKey(Schema.Boolean),
    queued: Schema.optionalKey(Schema.Boolean),
    /** On a coordinator's session: the names of the machines its workers use, in order. */
    workerMachines: Schema.optionalKey(Schema.Array(Schema.String)),
  },
  Run: {
    ...common,
    run: RunId,
    automation: AutomationId,
    step: Schema.optionalKey(Schema.String),
    repo: Schema.optionalKey(RepoSlug),
  },
  Check: {
    ...common,
    check: CheckId,
    name: Schema.String,
    repo: RepoSlug,
  },
});

export type LiveItem = typeof LiveItem.Type;

export const LiveChange = Schema.TaggedUnion({
  Upsert: { item: LiveItem },
  Remove: { key: Schema.NonEmptyString },
});

export type LiveChange = typeof LiveChange.Type;

export const LiveFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
});

export interface LiveFilter extends Schema.Schema.Type<typeof LiveFilter> {}

/** The detail an agent reads: the item and the chain above it. */
export const Explained = Schema.Struct({
  item: LiveItem,
  chain: Schema.Array(LiveItem),
});

export interface Explained extends Schema.Schema.Type<typeof Explained> {}

export const LiveKey = Schema.Struct({ key: Schema.NonEmptyString });

export interface LiveKey extends Schema.Schema.Type<typeof LiveKey> {}

export class LiveItemGone extends Schema.TaggedError<LiveItemGone>()(
  "LiveItemGone",
  { key: Schema.NonEmptyString },
) {}
