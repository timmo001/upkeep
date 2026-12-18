/**
 * The sessions' shapes: every agent session with its role, owner chain, why
 * it's running and the model profile it runs on. A session's owner comes
 * from its parent session or its work; one with neither is General's,
 * flagged as unowned, never guessed.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  Instant,
  MachineId,
  RunId,
  SessionId,
  WorkId,
} from "../ids.ts";

/** The roles the models table fills; the profiles map gives each a model. */
export const Role = Schema.Literals([
  "coordinator",
  "researcher",
  "investigator",
  "builder",
  "reviewer",
  "quick",
]);

export type Role = typeof Role.Type;

export const Runner = Schema.Literals(["headless", "herdr"]);

export type Runner = typeof Runner.Type;

export const Owner = Schema.Struct({
  coordinator: CoordinatorId,
  work: Schema.optionalKey(WorkId),
  parent: Schema.optionalKey(SessionId),
  run: Schema.optionalKey(RunId),
  /** Set when nothing owned it and it went to General. Shown in Decisions. */
  flagged: Schema.optionalKey(Schema.Literal("unowned")),
});

export interface Owner extends Schema.Schema.Type<typeof Owner> {}

export const SessionState = Schema.Literals([
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
  "ended",
]);

export type SessionState = typeof SessionState.Type;

export const Session = Schema.Struct({
  id: SessionId,
  title: Schema.String,
  role: Role,
  owner: Owner,
  /** Why it was started, in a line. */
  why: Schema.String,
  /** Why it's still there, when it's waiting or idle. */
  until: Schema.optionalKey(Schema.String),
  profile: Schema.NonEmptyString,
  machine: MachineId,
  runner: Runner,
  directory: Schema.String,
  state: SessionState,
  startedAt: Instant,
  endedAt: Schema.optionalKey(Instant),
  /** The session this one replaced, after a fresh-session handover. */
  replaces: Schema.optionalKey(SessionId),
});

export interface Session extends Schema.Schema.Type<typeof Session> {}

/** What `start` takes. `coordinator` is only for a coordinator's own session. */
export const StartSpec = Schema.Struct({
  title: Schema.NonEmptyString,
  role: Role,
  why: Schema.NonEmptyString,
  prompt: Schema.String,
  parent: Schema.optionalKey(SessionId),
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  coordinator: Schema.optionalKey(CoordinatorId),
  machine: Schema.optionalKey(MachineId),
  runner: Schema.optionalKey(Runner),
  directory: Schema.optionalKey(Schema.String),
});

export interface StartSpec extends Schema.Schema.Type<typeof StartSpec> {}

export const SessionRef = Schema.Struct({ session: SessionId });

export interface SessionRef extends Schema.Schema.Type<typeof SessionRef> {}

export const SessionFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  machine: Schema.optionalKey(MachineId),
  states: Schema.optionalKey(Schema.Array(SessionState)),
  flagged: Schema.optionalKey(Schema.Boolean),
});

export interface SessionFilter extends Schema.Schema.Type<
  typeof SessionFilter
> {}

/** Links a session OpenCode started outside Upkeep into the owner chain. */
export const Link = Schema.Struct({
  session: SessionId,
  parent: Schema.optionalKey(SessionId),
  work: Schema.optionalKey(WorkId),
  coordinator: Schema.optionalKey(CoordinatorId),
  role: Schema.optionalKey(Role),
  why: Schema.optionalKey(Schema.String),
});

export interface Link extends Schema.Schema.Type<typeof Link> {}

/** Wakes a session with a message. An FYI never wakes; this is for real asks. */
export const Wake = Schema.Struct({
  session: SessionId,
  reason: Schema.Literals(["reply", "handover", "ask", "permission", "check"]),
  message: Schema.String,
});

export interface Wake extends Schema.Schema.Type<typeof Wake> {}

/** A change the worker saw on a running session. */
export const Observed = Schema.Struct({
  session: SessionId,
  state: SessionState,
  until: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
});

export interface Observed extends Schema.Schema.Type<typeof Observed> {}

export const Fresh = Schema.Struct({
  session: SessionId,
  handover: Schema.NonEmptyString,
});

export interface Fresh extends Schema.Schema.Type<typeof Fresh> {}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  { session: SessionId },
) {}

/** A link call that couldn't place the session. It fails loudly; nothing is guessed. */
export class LinkFailed extends Schema.TaggedError<LinkFailed>()("LinkFailed", {
  session: Schema.optionalKey(SessionId),
  reason: Schema.Literals([
    "parent-unknown",
    "work-unknown",
    "coordinator-unknown",
    "conflict",
  ]),
  message: Schema.String,
}) {}

/** No connected machine can run the session. */
export class NoRunner extends Schema.TaggedError<NoRunner>()("NoRunner", {
  runner: Schema.optionalKey(Runner),
  machine: Schema.optionalKey(MachineId),
}) {}

export class SessionEnded extends Schema.TaggedError<SessionEnded>()(
  "SessionEnded",
  { session: SessionId },
) {}
