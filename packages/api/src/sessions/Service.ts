/**
 * The Sessions service: every agent session Upkeep starts or links, with its
 * owner chain. A worker's worker inherits its work and coordinator; a
 * session a run started belongs to the run's `coordinator`; a
 * session with no parent, work or run is General's, flagged, and shows in
 * Decisions. There is no "newest coordinator" path: a link that can't place
 * a session fails with `LinkFailed`. Compaction and periodic fresh sessions
 * are started here; the plugin only rebuilds the brief. Transcripts stay on
 * the session's machine: `transcript`, `follow` and `say` reach it through
 * the worker channel. The server implements it in `server/src/sessions/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type { CoordinatorNotFound } from "../coordinators/Schema.ts";
import type { NotDelivered } from "../requests/Schema.ts";
import type { SearchQuery } from "../search.ts";
import type { WorkNotFound } from "../work/Schema.ts";
import type {
  Catalog,
  CatalogSource,
  CommandFailed,
  Commanded,
  Ended,
  EndAnswer,
  EndSession,
  LeftAnswer,
  LeftNotStopped,
  LeftOvers,
  StopLeft,
  StoppedLeft,
  Failed,
  NudgeFailed,
  ScriptStuck,
  Fresh,
  AfterNotFound,
  MessageNotFound,
  ReadMessage,
  FocusFailed,
  Focus,
  Focused,
  FollowSession,
  Link,
  LinkFailed,
  ModelInfo,
  ModelSource,
  NoRunner,
  Observed,
  Owner,
  Profile,
  ReadTranscript,
  RecordMedia,
  Rename,
  RunCommand,
  Say,
  Session,
  SessionEnded,
  SessionFilter,
  SessionNotFound,
  SessionRef,
  SetModel,
  SubagentModels,
  SkillsRefused,
  Started,
  StartSpec,
  TakesNoMessages,
  Transcript,
  TranscriptMessage,
  UserUnanswered,
  Wake,
  WorkerOutdated,
} from "./Schema.ts";

export interface Interface {
  /** Places the session in the owner chain, then asks a machine to run it. */
  readonly start: (
    input: StartSpec,
  ) => Effect.Effect<
    Started,
    LinkFailed | NoRunner | WorkNotFound | CoordinatorNotFound | NotDelivered
  >;
  readonly get: (input: SessionRef) => Effect.Effect<Session, SessionNotFound>;
  readonly list: (
    input: SessionFilter,
  ) => Effect.Effect<ReadonlyArray<Session>>;
  readonly ownerOf: (
    input: SessionRef,
  ) => Effect.Effect<Owner, SessionNotFound>;
  /**
   * The role's list for a subagent of `parent`, in order and without the
   * models cooling down. A parent Upkeep doesn't know, or that nothing owns,
   * gets the role's own list.
   */
  readonly subagentModels: (
    input: SubagentModels,
  ) => Effect.Effect<ReadonlyArray<Profile>>;
  /** Puts a session started outside Upkeep into the owner chain. */
  readonly link: (input: Link) => Effect.Effect<Session, LinkFailed>;
  readonly wake: (
    input: Wake,
  ) => Effect.Effect<void, SessionNotFound | SessionEnded | NoRunner>;
  /** Asks the session to compact; the plugin rebuilds its brief after. */
  readonly compact: (
    input: SessionRef,
  ) => Effect.Effect<void, SessionNotFound | SessionEnded | NoRunner>;
  /** Starts a successor from a handover; the old session stays readable. */
  readonly fresh: (
    input: Fresh,
  ) => Effect.Effect<Session, SessionNotFound | NoRunner>;
  /**
   * `ended` is who ends it, the user when left out. An agent is refused for an
   * hour after the user's message to it, while that has no answer. Asked for
   * `leftRunning`, it answers with the commands the ended agents left.
   */
  readonly end: (
    input: Pick<EndSession, "session" | "leftRunning">,
    ended?: Ended,
  ) => Effect.Effect<EndAnswer, SessionNotFound | UserUnanswered>;
  /** Stops a command an ended agent left running, on `who`'s word, and answers once it's gone. */
  readonly stopLeft: (
    input: Omit<StopLeft, "by">,
    who: Ended,
  ) => Effect.Effect<StoppedLeft, LeftNotStopped>;
  /** Stops the turn that's running and leaves the session open and idle. */
  readonly interrupt: (
    input: SessionRef,
  ) => Effect.Effect<void, SessionNotFound | SessionEnded | NoRunner>;
  /** Renames a live session, in the store and in OpenCode, and answers with it. */
  readonly rename: (
    input: Rename,
  ) => Effect.Effect<Session, SessionNotFound | SessionEnded | NoRunner>;
  /** Opens or focuses a live session in a desktop's Herdr window; `FocusFailed` carries Herdr's or hc's own refusal. */
  readonly focus: (
    input: Focus,
  ) => Effect.Effect<
    Focused,
    SessionNotFound | SessionEnded | NoRunner | FocusFailed
  >;
  /** A worker's report of what it saw on a session. */
  readonly observe: (
    input: Observed,
  ) => Effect.Effect<Session, SessionNotFound>;
  /** A worker's report of a turn that failed on its model's provider; the server moves the session or retries it. */
  readonly failed: (input: Failed) => Effect.Effect<void, SessionNotFound>;
  /**
   * A worker's report of a stuck script. The first stops it and says why; a
   * second within 15 minutes only stops it, and tells the user.
   */
  readonly scriptStuck: (
    input: ScriptStuck,
  ) => Effect.Effect<void, SessionNotFound>;
  /**
   * A worker's minute on the groups of commands it has: which of their agents
   * have ended, its machine's limits and whether it's full. What it reports
   * doing gets one Log row each, and a coordinator is asked about one still
   * working that it slowed or paused.
   */
  readonly leftOvers: (input: LeftOvers) => Effect.Effect<LeftAnswer>;
  /** A worker's report that telling a session to carry on after OpenCode restarted failed. */
  readonly nudgeFailed: (
    input: NudgeFailed,
  ) => Effect.Effect<void, SessionNotFound>;
  /**
   * A worker's account of one reply's pictures and videos. `uploader` is the
   * token its uploads are kept under, which only the server has to give.
   */
  readonly recordMedia: (
    input: RecordMedia,
    uploader?: string,
  ) => Effect.Effect<void, SessionNotFound>;
  /** The session's transcript, recent first, read from its machine. */
  readonly transcript: (
    input: ReadTranscript,
  ) => Effect.Effect<Transcript, SessionNotFound | NoRunner>;
  /** One message whole, by its id, from its machine. */
  readonly message: (
    input: ReadMessage,
  ) => Effect.Effect<
    TranscriptMessage,
    SessionNotFound | NoRunner | MessageNotFound | WorkerOutdated
  >;
  /**
   * New and changed transcript messages as they're written, from its
   * machine. Fails `AfterNotFound` when the caller's `after` can't be found.
   */
  readonly follow: (
    input: FollowSession,
  ) => Stream.Stream<
    TranscriptMessage,
    SessionNotFound | NoRunner | AfterNotFound
  >;
  /**
   * Sends the session his message, through its machine to its runner.
   * `fromUser` is one he wrote on the dashboard: its coordinator is told.
   */
  readonly say: (
    input: Say,
    fromUser?: boolean,
  ) => Effect.Effect<
    void,
    | SessionNotFound
    | SessionEnded
    | TakesNoMessages
    | NoRunner
    | NotDelivered
    | WorkerOutdated
    | SkillsRefused
  >;
  /** What a chat's box can offer, read from its session's machine, or the machine a coordinator's next session would be on. */
  readonly catalog: (
    input: CatalogSource,
  ) => Effect.Effect<
    Catalog,
    | SessionNotFound
    | SessionEnded
    | CoordinatorNotFound
    | NoRunner
    | WorkerOutdated
  >;
  /** Runs a slash command in a live session, and answers with the message it made there. */
  readonly command: (
    input: RunCommand,
    fromUser?: boolean,
  ) => Effect.Effect<
    Commanded,
    | SessionNotFound
    | SessionEnded
    | TakesNoMessages
    | NoRunner
    | NotDelivered
    | WorkerOutdated
    | SkillsRefused
    | CommandFailed
  >;
  /** The models a machine's OpenCode offers, favourites first, then recents, then by provider; from a session's machine or one named. */
  readonly models: (
    input: ModelSource,
  ) => Effect.Effect<
    ReadonlyArray<ModelInfo>,
    SessionNotFound | SessionEnded | NoRunner | WorkerOutdated
  >;
  /** Switches a live session to a model, from the next step of a turn under way or the next time it runs, and answers with it, its profile now the pick. */
  readonly setModel: (
    input: SetModel,
  ) => Effect.Effect<
    Session,
    SessionNotFound | SessionEnded | NoRunner | WorkerOutdated
  >;
  /** Sessions whose title or why matches, newest first. */
  readonly search: (
    input: SearchQuery,
  ) => Effect.Effect<ReadonlyArray<Session>>;
  /** Every started, linked or changed session, from an in-process pubsub. */
  readonly changes: () => Stream.Stream<Session>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/sessions/Service",
) {}
