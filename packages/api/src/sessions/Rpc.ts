/**
 * The Sessions service's RPC group, and `layerRemote`, the service answered
 * by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { CoordinatorNotFound } from "../coordinators/Schema.ts";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import { NotDelivered } from "../requests/Schema.ts";
import { SearchQuery } from "../search.ts";
import { WorkNotFound } from "../work/Schema.ts";
import {
  AfterNotFound,
  Catalog,
  CatalogSource,
  MessageNotFound,
  ReadMessage,
  CommandFailed,
  Commanded,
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
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("sessions.start", {
    payload: StartSpec,
    success: Started,
    error: Schema.Union([
      LinkFailed,
      NoRunner,
      WorkNotFound,
      CoordinatorNotFound,
      NotDelivered,
    ]),
  }),
  Rpc.make("sessions.get", {
    payload: SessionRef,
    success: Session,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.list", {
    payload: SessionFilter,
    success: Schema.Array(Session),
  }),
  Rpc.make("sessions.ownerOf", {
    payload: SessionRef,
    success: Owner,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.subagentModels", {
    payload: SubagentModels,
    success: Schema.Array(Profile),
  }),
  Rpc.make("sessions.link", {
    payload: Link,
    success: Session,
    error: LinkFailed,
  }),
  Rpc.make("sessions.wake", {
    payload: Wake,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  Rpc.make("sessions.compact", {
    payload: SessionRef,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  Rpc.make("sessions.fresh", {
    payload: Fresh,
    success: Session,
    error: Schema.Union([SessionNotFound, NoRunner]),
  }),
  Rpc.make("sessions.end", {
    payload: EndSession,
    success: EndAnswer,
    error: Schema.Union([SessionNotFound, UserUnanswered]),
  }),
  Rpc.make("sessions.stopLeft", {
    payload: StopLeft,
    success: StoppedLeft,
    error: LeftNotStopped,
  }),
  /** Stops the turn that's running and leaves the session open (release-17: 2b). */
  Rpc.make("sessions.interrupt", {
    payload: SessionRef,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  /** Changes the title in the store and in OpenCode, keeping it through the Watcher's put-back. */
  Rpc.make("sessions.rename", {
    payload: Rename,
    success: Session,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  /** Opens or focuses the session in a connected desktop's Herdr window. */
  Rpc.make("sessions.focus", {
    payload: Focus,
    success: Focused,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner, FocusFailed]),
  }),
  Rpc.make("sessions.observe", {
    payload: Observed,
    success: Session,
    error: SessionNotFound,
  }),
  /**
   * A turn failed on its model's provider. The server sorts the error and,
   * for a limit, too large a context or a provider error, moves the session
   * down its model list or retries it.
   */
  Rpc.make("sessions.failed", { payload: Failed, error: SessionNotFound }),
  Rpc.make("sessions.scriptStuck", {
    payload: ScriptStuck,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.leftOvers", {
    payload: LeftOvers,
    success: LeftAnswer,
  }),
  Rpc.make("sessions.nudgeFailed", {
    payload: NudgeFailed,
    error: SessionNotFound,
  }),
  /** What a worker did with the pictures and videos one of its session's replies points at. */
  Rpc.make("sessions.recordMedia", {
    payload: RecordMedia,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.transcript", {
    payload: ReadTranscript,
    success: Transcript,
    error: Schema.Union([SessionNotFound, NoRunner]),
  }),
  /**
   * One message of a session whole, read from its machine, for what `brief`
   * cut. A worker too old to answer is `WorkerOutdated`.
   */
  Rpc.make("sessions.message", {
    payload: ReadMessage,
    success: TranscriptMessage,
    error: Schema.Union([
      SessionNotFound,
      NoRunner,
      MessageNotFound,
      WorkerOutdated,
    ]),
  }),
  Rpc.make("sessions.follow", {
    payload: FollowSession,
    success: TranscriptMessage,
    error: Schema.Union([SessionNotFound, NoRunner, AfterNotFound]),
    stream: true,
  }),
  /**
   * The models a machine's OpenCode offers, ordered as its picker orders them,
   * from a session's machine or one named. A worker too old to answer is
   * `WorkerOutdated`.
   */
  Rpc.make("sessions.models", {
    payload: ModelSource,
    success: Schema.Array(ModelInfo),
    error: Schema.Union([
      SessionNotFound,
      SessionEnded,
      NoRunner,
      WorkerOutdated,
    ]),
  }),
  /** Switches the session to a model, from the next step of a turn under way or the next time it runs, and records it as the session's profile. */
  Rpc.make("sessions.setModel", {
    payload: SetModel,
    success: Session,
    error: Schema.Union([
      SessionNotFound,
      SessionEnded,
      NoRunner,
      WorkerOutdated,
    ]),
  }),
  Rpc.make("sessions.say", {
    payload: Say,
    error: Schema.Union([
      SessionNotFound,
      SessionEnded,
      TakesNoMessages,
      NoRunner,
      NotDelivered,
      WorkerOutdated,
      SkillsRefused,
    ]),
  }),
  /**
   * What a chat's box can offer: the commands, skills, agents and references
   * of its session's folder as that kind of chat keeps them, with Upkeep's
   * own actions. A coordinator with no session running lists from its
   * machine's scratch folder. A worker too old to answer is `WorkerOutdated`.
   */
  Rpc.make("sessions.catalog", {
    payload: CatalogSource,
    success: Catalog,
    error: Schema.Union([
      SessionNotFound,
      SessionEnded,
      CoordinatorNotFound,
      NoRunner,
      WorkerOutdated,
    ]),
  }),
  /** Runs a slash command in a session, which OpenCode expands; `CommandFailed` says why when it didn't run. */
  Rpc.make("sessions.command", {
    payload: RunCommand,
    success: Commanded,
    error: Schema.Union([
      SessionNotFound,
      SessionEnded,
      TakesNoMessages,
      NoRunner,
      NotDelivered,
      WorkerOutdated,
      SkillsRefused,
      CommandFailed,
    ]),
  }),
  Rpc.make("sessions.search", {
    payload: SearchQuery,
    success: Schema.Array(Session),
  }),
  Rpc.make("sessions.changes", { success: Session, stream: true }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      start: (input) => call(client["sessions.start"](input)),
      get: (input) => call(client["sessions.get"](input)),
      list: (input) => call(client["sessions.list"](input)),
      ownerOf: (input) => call(client["sessions.ownerOf"](input)),
      subagentModels: (input) => call(client["sessions.subagentModels"](input)),
      link: (input) => call(client["sessions.link"](input)),
      wake: (input) => call(client["sessions.wake"](input)),
      compact: (input) => call(client["sessions.compact"](input)),
      fresh: (input) => call(client["sessions.fresh"](input)),
      end: (input) => call(client["sessions.end"](input)),
      stopLeft: (input) => call(client["sessions.stopLeft"](input)),
      interrupt: (input) => call(client["sessions.interrupt"](input)),
      rename: (input) => call(client["sessions.rename"](input)),
      focus: (input) => call(client["sessions.focus"](input)),
      observe: (input) => call(client["sessions.observe"](input)),
      failed: (input) => call(client["sessions.failed"](input)),
      scriptStuck: (input) => call(client["sessions.scriptStuck"](input)),
      leftOvers: (input) => call(client["sessions.leftOvers"](input)),
      nudgeFailed: (input) => call(client["sessions.nudgeFailed"](input)),
      recordMedia: (input) => call(client["sessions.recordMedia"](input)),
      transcript: (input) => call(client["sessions.transcript"](input)),
      message: (input) => call(client["sessions.message"](input)),
      follow: (input) => stream(client["sessions.follow"](input)),
      models: (input) => call(client["sessions.models"](input)),
      setModel: (input) => call(client["sessions.setModel"](input)),
      say: (input) => call(client["sessions.say"](input)),
      catalog: (input) => call(client["sessions.catalog"](input)),
      command: (input) => call(client["sessions.command"](input)),
      search: (input) => call(client["sessions.search"](input)),
      changes: () => stream(client["sessions.changes"]()),
    });
  }),
);
