/**
 * The worker channel: one WebSocket each worker dials out to the server, with
 * Effect RPC both ways over it. The worker calls `ServerRpcs` (the same group
 * every client calls); the server calls `WorkerRpcs`, below, on the same
 * socket. A small multiplexer we own prefixes each frame with the side that
 * made the call (`W` or `S`); Effect's stock socket client and server
 * protocols run unchanged above it.
 *
 * What the link guarantees, from the spike:
 * - A call in flight when the link drops fails; it is not replayed. Calls
 *   that change state carry a `key`, so a retry after a drop is safe.
 * - A call made while disconnected fails at once. Callers that should wait
 *   retry with a schedule.
 * - The ping timeout closes the real WebSocket, so a half-open link redials.
 * - Handlers only see a connection number; a worker's identity comes from
 *   its login on the upgrade, kept per connection.
 * - The server keeps one `WorkerRpcs` client per connection, looked up by
 *   machine.
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { BriefCommit, ScannedCheckout } from "./coordinators/Schema.ts";
import { RequestFile } from "./files.ts";
import { PullAsk, PullGathered, PullRefused } from "./held/Schema.ts";
import {
  InboxMessageId,
  InboxThreadId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
} from "./ids.ts";
import { Send as InboxSend, InboxUnreachable } from "./inbox/Schema.ts";
import {
  Checked,
  MoveCheck,
  MoveStepFailed,
  Packed,
  PackRequest,
  Unpacked,
  UnpackRequest,
} from "./moves/Schema.ts";
import { Notification } from "./notifier/Schema.ts";
import {
  AfterNotFound,
  Commanded,
  MessageNotFound,
  ReadMessage,
  FollowSession,
  LeftRunning,
  Listed,
  ModelInfo,
  ModelRef,
  Profile,
  ReadTranscript,
  RunCommand,
  Runner,
  Session,
  StartSpec,
  Transcript,
  TranscriptMessage,
} from "./sessions/Schema.ts";

/** What the worker runs now. */
export const Described = Schema.Struct({
  machine: MachineId,
  version: Schema.String,
  protocol: Schema.Int,
  freeLanes: Schema.Int,
  runs: Schema.Array(RunId),
  sessions: Schema.Array(SessionId),
});

export interface Described extends Schema.Schema.Type<typeof Described> {}

/** A session for the worker to start; it answers with OpenCode's session id. */
export const RunSession = Schema.Struct({
  /** Repeating a key returns the session already started for it. */
  key: Schema.NonEmptyString,
  spec: StartSpec,
  profile: Profile,
  brief: Schema.optionalKey(Schema.String),
  /** Files that come with the prompt; the worker fetches them from the server. */
  files: Schema.optionalKey(Schema.Array(RequestFile)),
});

export interface RunSession extends Schema.Schema.Type<typeof RunSession> {}

export const SessionMessage = Schema.Struct({
  /**
   * Repeating a key sends nothing new. A key that is an OpenCode message id
   * (`msg_…`) is the message's id too.
   */
  key: Schema.NonEmptyString,
  session: SessionId,
  message: Schema.String,
  /** Files that come with it; the worker fetches them from the server. */
  files: Schema.optionalKey(Schema.Array(RequestFile)),
  /** Ids of the skills that go with it. */
  skills: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Interrupt the running turn first, then send (release-17: 2c). */
  steer: Schema.optionalKey(Schema.Boolean),
});

export interface SessionMessage extends Schema.Schema.Type<
  typeof SessionMessage
> {}

/** `RunCommand` as a worker takes it, with files to fetch from the server. */
export const WorkerCommand = Schema.Struct({
  ...RunCommand.fields,
  files: Schema.optionalKey(Schema.Array(RequestFile)),
});

export interface WorkerCommand extends Schema.Schema.Type<
  typeof WorkerCommand
> {}

/** The folder whose catalogue to read: a session's, or this machine's scratch folder without one. */
export const CatalogRequest = Schema.Struct({
  session: Schema.optionalKey(SessionId),
});

export interface CatalogRequest extends Schema.Schema.Type<
  typeof CatalogRequest
> {}

export const WorkerSessionRef = Schema.Struct({ session: SessionId });

/** A command an ended agent left, by the name its group goes by on this machine. */
export const WorkerStopLeft = Schema.Struct({
  group: Schema.String,
  invocation: Schema.String,
});

export interface WorkerStopLeft extends Schema.Schema.Type<
  typeof WorkerStopLeft
> {}

export const WorkerStoppedLeft = Schema.Struct({
  /** Why it wasn't stopped; left out once it's gone. */
  refused: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(SessionId),
  forced: Schema.optionalKey(Schema.Boolean),
});

export interface WorkerStoppedLeft extends Schema.Schema.Type<
  typeof WorkerStoppedLeft
> {}

export const WorkerStopSession = Schema.Struct({
  session: SessionId,
  /** Asks for the commands it leaves running. A worker from before it ignores this and answers empty. */
  leftRunning: Schema.optionalKey(Schema.Boolean),
});

export interface WorkerStopSession extends Schema.Schema.Type<
  typeof WorkerStopSession
> {}

/** Stops a stuck script, while it's still the one running. */
export const StopScript = Schema.Struct({
  session: SessionId,
  /** The `execute` part, as the worker that found it names it. */
  script: Schema.NonEmptyString,
  /** What made it stuck, in words. */
  seen: Schema.NonEmptyString,
  /** It's stuck a second time, so the session isn't asked to carry on. */
  again: Schema.Boolean,
  /** What the session is told. */
  message: Schema.NonEmptyString,
  /**
   * For an OpenCode subagent, the session that started it. OpenCode tells it
   * only that the subagent was cancelled, so it's told why in words.
   */
  parent: Schema.optionalKey(
    Schema.Struct({ session: SessionId, message: Schema.NonEmptyString }),
  ),
});

export interface StopScript extends Schema.Schema.Type<typeof StopScript> {}

export interface WorkerSessionRef extends Schema.Schema.Type<
  typeof WorkerSessionRef
> {}

export const RenameSession = Schema.Struct({
  session: SessionId,
  title: Schema.NonEmptyString,
});

export interface RenameSession extends Schema.Schema.Type<
  typeof RenameSession
> {}

export const SessionModel = Schema.Struct({
  session: SessionId,
  model: ModelRef,
});

export interface SessionModel extends Schema.Schema.Type<typeof SessionModel> {}

/** A session to bring to the front: where it runs, and what Herdr needs to open it. */
export const FocusSession = Schema.Struct({
  session: SessionId,
  machine: MachineId,
  runner: Runner,
  directory: Schema.String,
  title: Schema.String,
});

export interface FocusSession extends Schema.Schema.Type<typeof FocusSession> {}

/** Whether bringing a session to the front opened it afresh, or focused what was open. */
export const FocusOutcome = Schema.Struct({ opened: Schema.Boolean });

export interface FocusOutcome extends Schema.Schema.Type<typeof FocusOutcome> {}

export const WorkerRunRef = Schema.Struct({ run: RunId });

export interface WorkerRunRef extends Schema.Schema.Type<typeof WorkerRunRef> {}

export const LogLine = Schema.Struct({
  run: RunId,
  line: Schema.String,
});

export interface LogLine extends Schema.Schema.Type<typeof LogLine> {}

export const KeyedInboxSend = Schema.Struct({
  key: Schema.NonEmptyString,
  send: InboxSend,
});

export interface KeyedInboxSend extends Schema.Schema.Type<
  typeof KeyedInboxSend
> {}

export const InboxSent = Schema.Struct({
  thread: InboxThreadId,
  message: InboxMessageId,
  /** The thread's address as the Inbox gave it; a worker a version behind says none. */
  url: Schema.optionalKey(Schema.String),
});

export interface InboxSent extends Schema.Schema.Type<typeof InboxSent> {}

export const InboxWithdraw = Schema.Struct({
  thread: InboxThreadId,
  message: InboxMessageId,
  reason: Schema.String,
  /**
   * Also archive the Inbox thread when the message was its last open one
   * (release-17: 3d).
   */
  archive: Schema.optionalKey(Schema.Boolean),
  /**
   * The permission cards of a thread of other work, given when the message
   * was the last open one: the thread is marked read, and stays, if nothing
   * else in it is new to him.
   */
  read: Schema.optionalKey(Schema.Array(InboxMessageId)),
});

export interface InboxWithdraw extends Schema.Schema.Type<
  typeof InboxWithdraw
> {}

export const SelfUpdate = Schema.Struct({ version: Schema.NonEmptyString });

export interface SelfUpdate extends Schema.Schema.Type<typeof SelfUpdate> {}

export class NotRunningHere extends Schema.TaggedError<NotRunningHere>()(
  "NotRunningHere",
  {
    session: Schema.optionalKey(SessionId),
    run: Schema.optionalKey(RunId),
  },
) {}

/** The runner couldn't start the session: OpenCode down, Herdr missing. */
export class RunnerFailed extends Schema.TaggedError<RunnerFailed>()(
  "RunnerFailed",
  { message: Schema.String },
) {}

export class UpdateFailed extends Schema.TaggedError<UpdateFailed>()(
  "UpdateFailed",
  { message: Schema.String },
) {}

/**
 * Asks a machine to scan the local checkouts of some repositories, for a
 * coordinator's brief: `since` bounds the commits listed, and `builds` are
 * the commits of the builds Upkeep's machines run, so the scan can say which
 * repository they were built from.
 */
export const ScanRepos = Schema.Struct({
  repos: Schema.Array(RepoSlug),
  since: Instant,
  builds: Schema.Array(Schema.NonEmptyString),
});

export interface ScanRepos extends Schema.Schema.Type<typeof ScanRepos> {}

export const ScannedRepo = Schema.Struct({
  repo: RepoSlug,
  /** Absent when it couldn't be scanned; `unavailable` says why. */
  checkout: Schema.optionalKey(ScannedCheckout),
  /** Which of the asked `builds` the checkout contains. */
  builds: Schema.Array(Schema.NonEmptyString),
  /** On the default branch since `since`, newest first. */
  commits: Schema.Array(BriefCommit),
  unavailable: Schema.optionalKey(Schema.String),
});

export interface ScannedRepo extends Schema.Schema.Type<typeof ScannedRepo> {}

export const Scanned = Schema.Struct({ repos: Schema.Array(ScannedRepo) });

export interface Scanned extends Schema.Schema.Type<typeof Scanned> {}

export class WorkerRpcs extends RpcGroup.make(
  Rpc.make("worker.describe", { success: Described }),
  /** There may be runs to claim; the worker calls `runs.claim`. */
  Rpc.make("worker.nudge"),
  Rpc.make("worker.cancelRun", {
    payload: WorkerRunRef,
    error: NotRunningHere,
  }),
  /** The run's log as it's written, from the start. */
  Rpc.make("worker.followRun", {
    payload: WorkerRunRef,
    success: LogLine,
    error: NotRunningHere,
    stream: true,
  }),
  Rpc.make("worker.startSession", {
    payload: RunSession,
    success: Session,
    error: RunnerFailed,
  }),
  Rpc.make("worker.message", {
    payload: SessionMessage,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  Rpc.make("worker.transcript", {
    payload: ReadTranscript,
    success: Transcript,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /** One message whole, by its id. */
  Rpc.make("worker.transcriptMessage", {
    payload: ReadMessage,
    success: TranscriptMessage,
    error: Schema.Union([NotRunningHere, RunnerFailed, MessageNotFound]),
  }),
  /** New transcript messages as the runner writes them. */
  Rpc.make("worker.followSession", {
    payload: FollowSession,
    success: TranscriptMessage,
    error: Schema.Union([NotRunningHere, RunnerFailed, AfterNotFound]),
    stream: true,
  }),
  Rpc.make("worker.compact", {
    payload: WorkerSessionRef,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  Rpc.make("worker.stopSession", {
    payload: WorkerStopSession,
    // Empty unless asked, as a server from before it takes nothing else
    success: Schema.UndefinedOr(Schema.Array(LeftRunning)),
    error: NotRunningHere,
  }),
  /** Stops a command an ended agent left running. A worker from before doesn't have it. */
  Rpc.make("worker.stopLeft", {
    payload: WorkerStopLeft,
    success: WorkerStoppedLeft,
  }),
  /** Stops the turn that's running, leaving the session and its pane open (release-17: 2b). */
  Rpc.make("worker.interruptSession", {
    payload: WorkerSessionRef,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /** Answers whether it stopped the script: not one that has ended, or one behind a question. */
  Rpc.make("worker.stopScript", {
    payload: StopScript,
    success: Schema.Boolean,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /**
   * Sets the session's title in OpenCode; for a session Upkeep started it
   * also changes the title its marking keeps, so the relay doesn't put the
   * old one back.
   */
  Rpc.make("worker.renameSession", {
    payload: RenameSession,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /**
   * The models this machine's OpenCode offers, with its favourites, recents
   * and preferred variants read from its own saved picker state, ordered for
   * the picker. A worker that predates it answers an unknown-tag defect,
   * which the server reads as `WorkerOutdated`.
   */
  Rpc.make("worker.models", {
    success: Schema.Array(ModelInfo),
    error: RunnerFailed,
  }),
  /** Switches the session's model in OpenCode, from its next model call on. */
  Rpc.make("worker.setSessionModel", {
    payload: SessionModel,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /**
   * The commands, skills, agents and references a folder's OpenCode lists,
   * the skills its agent may not use left out. A worker that predates it, or
   * `worker.command`, answers an unknown-tag defect, which the server reads
   * as `WorkerOutdated`.
   */
  Rpc.make("worker.catalog", {
    payload: CatalogRequest,
    success: Listed,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /** Runs a slash command in the session. */
  Rpc.make("worker.command", {
    payload: WorkerCommand,
    success: Commanded,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /**
   * Opens or focuses the session in this machine's Herdr window, the one the
   * person looks at. `machine` is where the session runs, which may be
   * another machine than this one, reached through `hc`. A refusal from
   * `herdr-app` or `hc` is `RunnerFailed` with its message.
   */
  Rpc.make("worker.focusSession", {
    payload: FocusSession,
    success: FocusOutcome,
    error: Schema.Union([NotRunningHere, RunnerFailed]),
  }),
  /**
   * Whether this machine can carry the move, before anything is stopped: the
   * session isn't a subagent, no submodule has changes a move can't carry,
   * and what the checkouts would carry fits under the most a move takes.
   * It reads only, so a refusal leaves the agent working.
   */
  Rpc.make("worker.checkMove", {
    payload: MoveCheck,
    success: Checked,
    error: MoveStepFailed,
  }),
  /**
   * Stops the turns of a move's sessions and their subagents and reads them,
   * with each folder's commit, unpushed commits and uncommitted changes, and
   * uploads the whole to the server (`movePackPath`). It checks the move
   * again first and stops nothing it can't carry, and changes nothing else,
   * so it's safe to repeat.
   */
  Rpc.make("worker.packSession", {
    payload: PackRequest,
    success: Packed,
    error: MoveStepFailed,
  }),
  /**
   * Lands a move's pack, downloaded from the server: fresh worktrees at the
   * same commit with the changes in them, the sessions imported parents
   * first, and each given its handoff. It undoes what it did when it fails,
   * and a repeat for the same move, after a dropped link or a restart, finds
   * what it already landed and finishes the rest.
   */
  Rpc.make("worker.unpackSession", {
    payload: UnpackRequest,
    success: Unpacked,
    error: MoveStepFailed,
  }),
  Rpc.make("worker.notify", { payload: Notification }),
  Rpc.make("worker.inboxSend", {
    payload: KeyedInboxSend,
    success: InboxSent,
    error: InboxUnreachable,
  }),
  Rpc.make("worker.inboxWithdraw", {
    payload: InboxWithdraw,
    error: InboxUnreachable,
  }),
  Rpc.make("worker.selfUpdate", { payload: SelfUpdate, error: UpdateFailed }),
  /** Reads only: git on the machine's local checkouts, fetching each first with a short timeout. */
  Rpc.make("worker.scanRepos", { payload: ScanRepos, success: Scanned }),
  /** Reads only: a pull request an agent hands in, from the folder and GitHub. Sent to a worker that says it has `pulls`. */
  Rpc.make("worker.gatherPull", {
    payload: PullAsk,
    success: PullGathered,
    error: PullRefused,
  }),
) {}
