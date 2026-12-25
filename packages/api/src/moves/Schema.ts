/**
 * The Moves shapes: a session moving to another machine with everything
 * under it, and what the two workers carry between them. A move is the
 * session, the workers it started on its machine and every subagent of each,
 * with their checkouts' unpushed commits and uncommitted changes; the copy
 * lands in fresh worktrees at the same commit and carries on from a handoff.
 * `dot session send|queue|cancel` call the operations by their JSON, so a
 * move's fields and the refusal texts are part of that contract.
 */
import { Schema } from "effect";
import { Instant, Json, MachineId, SessionId } from "../ids.ts";

export const MoveId = Schema.NonEmptyString.pipe(Schema.brand("MoveId"));

export type MoveId = typeof MoveId.Type;

/**
 * `moving` now; `waiting` for its target machine to come back, with the
 * sessions held on the server; `landed`, with only archiving the originals
 * left until their machine is back; or over: `done`, `failed` or
 * `cancelled`. A waiting move is the only one that can be cancelled.
 */
export const MoveState = Schema.Literals([
  "moving",
  "waiting",
  "landed",
  "done",
  "failed",
  "cancelled",
]);

export type MoveState = typeof MoveState.Type;

/** Whether a move is over: done, failed or cancelled. */
export const moveEnded = (state: MoveState) =>
  state === "done" || state === "failed" || state === "cancelled";

/** A move, as `dot session` reads it: times are milliseconds since the epoch. */
export const Move = Schema.Struct({
  id: MoveId,
  /** The session the move was asked for. */
  session: SessionId,
  title: Schema.String,
  from: MachineId,
  to: MachineId,
  state: MoveState,
  /** The whole tree that moves, parents first, once it's known. */
  sessions: Schema.Array(SessionId),
  /** What it's doing, or why it stopped. */
  message: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  /** Set on a cancelled move the server gave up itself, not one a person cancelled. */
  dropped: Schema.optionalKey(Schema.Boolean),
});

export interface Move extends Schema.Schema.Type<typeof Move> {}

export const Moves = Schema.Struct({
  /** The moves going on, and the ones that ended in the last hour, newest first. */
  moves: Schema.Array(Move),
  /** The machines a session can move to. */
  targets: Schema.Array(MachineId),
  /** When the server started: it counts no machine as away from before this. */
  since: Schema.optionalKey(Instant),
  /** The machine that holds the session copies, when the settings name one. */
  keeper: Schema.optionalKey(MachineId),
  /**
   * Moves a person cancelled over an hour ago, from a machine that's still
   * away: their sessions are left there. Not among `moves`, which are the
   * recent ones.
   */
  leftThere: Schema.optionalKey(Schema.Array(Move)),
});

export interface Moves extends Schema.Schema.Type<typeof Moves> {}

/** Without `from`, the session moves from the machine it's on. */
export const MoveStart = Schema.Struct({
  session: SessionId,
  to: MachineId,
  from: Schema.optionalKey(MachineId),
});

export interface MoveStart extends Schema.Schema.Type<typeof MoveStart> {}

export const MoveRef = Schema.Struct({ move: MoveId });

export interface MoveRef extends Schema.Schema.Type<typeof MoveRef> {}

/** The move can't go ahead, in a sentence a person reads: "It's already on Station". */
export class MoveRefused extends Schema.TaggedError<MoveRefused>()(
  "MoveRefused",
  { message: Schema.String },
) {}

/** A session as OpenCode exports it, kept whole so the copy is the same conversation. */
export const Transcript = Schema.Struct({
  info: Schema.Record(Schema.String, Json),
  messages: Schema.Array(Json),
});

export interface Transcript extends Schema.Schema.Type<typeof Transcript> {}

/**
 * A session's folder as a move carries it. A Git checkout carries its commit,
 * the commits on no remote as a base64 Git bundle, and its uncommitted changes,
 * untracked files included, as a base64 binary patch against that commit. Any
 * other folder carries nothing and is found again where it sits, or, for one
 * of Upkeep's scratch folders, made again, empty, on the new machine.
 */
export const CheckoutPack = Schema.TaggedUnion({
  Git: {
    /** The folder the checkout's session worked in, on the old machine. */
    directory: Schema.String,
    /** The repository, `owner/name`, when its remote is on GitHub. */
    repo: Schema.String,
    /** Where within the checkout the session works, or "" at its top. */
    subdirectory: Schema.String,
    /** The branch checked out, or null when detached. */
    branch: Schema.NullOr(Schema.String),
    head: Schema.String,
    commits: Schema.Int,
    files: Schema.Int,
    bundle: Schema.String,
    patch: Schema.String,
    /** Files that look like secrets and no commit tracks, left on the old machine; names within the checkout. */
    left: Schema.Array(Schema.String),
  },
  Plain: {
    directory: Schema.String,
    /** Its name in Upkeep's scratch folder on the old machine, when it sits directly under it: the new machine makes its own. */
    scratch: Schema.optionalKey(Schema.String),
  },
});

export type CheckoutPack = typeof CheckoutPack.Type;

/** One session of a move: its transcript, where it worked and whether it was mid-turn. */
export const PackedSession = Schema.Struct({
  id: SessionId,
  /** The session that started it, when that's another of the move's. */
  parent: Schema.NullOr(SessionId),
  title: Schema.String,
  directory: Schema.String,
  /** Its turn was stopped for the move, so the copy carries on from where it was. */
  running: Schema.Boolean,
  transcript: Transcript,
});

export interface PackedSession extends Schema.Schema.Type<
  typeof PackedSession
> {}

/**
 * Everything one machine hands over for a move: sessions parents first, and
 * their folders. It's too big for a message, so it travels as a file over
 * HTTP (`movePackPath`): the old machine uploads it, the server keeps it
 * until the move is over, and the new machine downloads it.
 */
export const Pack = Schema.Struct({
  sessions: Schema.Array(PackedSession),
  folders: Schema.Array(CheckoutPack),
});

export interface Pack extends Schema.Schema.Type<typeof Pack> {}

/** What goes in place of a session's copy when its checkouts can't be packed: why, as a move would refuse them. */
export const SnapshotSkipped = Schema.Struct({
  skipped: Schema.NonEmptyString,
});

export interface SnapshotSkipped extends Schema.Schema.Type<
  typeof SnapshotSkipped
> {}

/** The session the move is asked for and the workers of it that move with it; their subagents are found on the machine. */
export const MoveCheck = Schema.Struct({
  session: SessionId,
  members: Schema.Array(SessionId),
});

export interface MoveCheck extends Schema.Schema.Type<typeof MoveCheck> {}

/** Why the machine can't carry the move, in a sentence a person reads, or none when it can. */
export const Checked = Schema.Struct({ refusal: Schema.NullOr(Schema.String) });

export interface Checked extends Schema.Schema.Type<typeof Checked> {}

/** What the old machine is asked to pack: the move, the sessions at its top, and the one asked for. */
export const PackRequest = Schema.Struct({
  move: MoveId,
  ...MoveCheck.fields,
});

export interface PackRequest extends Schema.Schema.Type<typeof PackRequest> {}

/** What the old machine says it packed and uploaded: the sessions it holds now, and what it left behind. */
export const Packed = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({ id: SessionId, title: Schema.String }),
  ),
  leftBehind: Schema.Array(Schema.String),
});

export interface Packed extends Schema.Schema.Type<typeof Packed> {}

/** What the new machine is asked to land: the move whose pack it downloads, and where it came from. */
export const UnpackRequest = Schema.Struct({
  move: MoveId,
  session: SessionId,
  from: MachineId,
  /** Set when `from` went away and this is its last copy: `resume` says whether it was working. */
  carriedOn: Schema.optionalKey(Schema.Struct({ resume: Schema.Boolean })),
});

export interface UnpackRequest extends Schema.Schema.Type<
  typeof UnpackRequest
> {}

/** Where each session landed, after the new machine imported it and gave it its handoff. */
export const Unpacked = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({ id: SessionId, directory: Schema.String }),
  ),
});

export interface Unpacked extends Schema.Schema.Type<typeof Unpacked> {}

/** The machine couldn't pack or unpack, in a sentence for the move's message. */
export class MoveStepFailed extends Schema.TaggedError<MoveStepFailed>()(
  "MoveStepFailed",
  { message: Schema.String },
) {}
