/**
 * The two ports the runtime routes to and doesn't implement: the session
 * runner (W2's runners, behind `worker.startSession` and its kin) and the
 * Inbox door (W2's `plannotator inbox` client, behind `worker.inboxSend`).
 * Each has a default that says it's absent, so a worker without them still
 * runs scripts; the runtime uses W2's layers on machines that have the tools.
 */
import {
  type CatalogRequest,
  type FocusOutcome,
  type FocusSession,
  type InboxSent,
  type InboxWithdraw,
  type KeyedInboxSend,
  NotRunningHere,
  type RenameSession,
  type RunSession,
  RunnerFailed,
  type SessionMessage,
  type SessionModel,
  type WorkerCommand,
  type WorkerSessionRef,
  type WorkerStopLeft,
  type WorkerStoppedLeft,
  type WorkerStopSession,
  type StopScript,
} from "@upkeep/api/channel";
import type { SessionId } from "@upkeep/api/ids";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import {
  MoveStepFailed,
  type Packed,
  type PackRequest,
  type MoveCheck,
  type Checked,
  type Unpacked,
  type UnpackRequest,
} from "@upkeep/api/moves/Schema";
import type {
  AfterNotFound,
  Commanded,
  FollowSession,
  LeftRunning,
  Listed,
  MessageNotFound,
  ModelInfo,
  ReadMessage,
  ReadTranscript,
  Runner,
  Session,
  Transcript,
  TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import { Context, Effect, Layer, Stream } from "effect";

export class SessionRunner extends Context.Service<
  SessionRunner,
  {
    /** The runners this machine has, for its hello. */
    readonly runners: () => Effect.Effect<ReadonlyArray<Runner>>;
    /** The sessions it's running now, for `worker.describe`. */
    readonly sessions: () => Effect.Effect<ReadonlyArray<SessionId>>;
    readonly start: (input: RunSession) => Effect.Effect<Session, RunnerFailed>;
    readonly message: (
      input: SessionMessage,
    ) => Effect.Effect<void, NotRunningHere | RunnerFailed>;
    /** What a session's folder lists for a chat's box, or this machine's scratch folder's without one. */
    readonly catalog: (
      input: CatalogRequest,
    ) => Effect.Effect<Listed, NotRunningHere | RunnerFailed>;
    /** Runs a slash command in a session, and says which message it made. */
    readonly command: (
      input: WorkerCommand,
    ) => Effect.Effect<Commanded, NotRunningHere | RunnerFailed>;
    readonly transcript: (
      input: ReadTranscript,
    ) => Effect.Effect<Transcript, NotRunningHere | RunnerFailed>;
    readonly transcriptMessage: (
      input: ReadMessage,
    ) => Effect.Effect<
      TranscriptMessage,
      NotRunningHere | RunnerFailed | MessageNotFound
    >;
    readonly follow: (
      input: FollowSession,
    ) => Stream.Stream<
      TranscriptMessage,
      NotRunningHere | RunnerFailed | AfterNotFound
    >;
    readonly compact: (
      input: WorkerSessionRef,
    ) => Effect.Effect<void, NotRunningHere | RunnerFailed>;
    readonly stop: (
      input: WorkerStopSession,
    ) => Effect.Effect<ReadonlyArray<LeftRunning> | undefined, NotRunningHere>;
    /** Stops the running turn and leaves the session and its pane open. */
    readonly interrupt: (
      input: WorkerSessionRef,
    ) => Effect.Effect<void, NotRunningHere | RunnerFailed>;
    /** Stops a command an ended agent left running, or says why it wouldn't. */
    readonly stopLeft: (
      input: WorkerStopLeft,
    ) => Effect.Effect<WorkerStoppedLeft>;
    /** Stops a stuck script and tells the session why, unless it has ended. */
    readonly stopScript: (
      input: StopScript,
    ) => Effect.Effect<boolean, NotRunningHere | RunnerFailed>;
    /** Sets the session's title, and the one its marking keeps for the relay. */
    readonly rename: (
      input: RenameSession,
    ) => Effect.Effect<void, NotRunningHere | RunnerFailed>;
    /** Brings the session to the front in this machine's Herdr window. */
    readonly focus: (
      input: FocusSession,
    ) => Effect.Effect<FocusOutcome, NotRunningHere | RunnerFailed>;
    /** The models this machine's OpenCode offers, ordered for the picker. */
    readonly models: () => Effect.Effect<
      ReadonlyArray<ModelInfo>,
      RunnerFailed
    >;
    /** Switches the session's model in OpenCode, from its next model call on. */
    readonly setModel: (
      input: SessionModel,
    ) => Effect.Effect<void, NotRunningHere | RunnerFailed>;
  }
>()("@upkeep/worker/runtime/Ports/SessionRunner") {
  /** No runner: it starts nothing, and knows no session. */
  static readonly layerNone = Layer.succeed(
    SessionRunner,
    SessionRunner.of({
      runners: () => Effect.succeed([]),
      sessions: () => Effect.succeed([]),
      start: () =>
        Effect.fail(
          new RunnerFailed({ message: "No session runner on this worker" }),
        ),
      message: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      catalog: () =>
        Effect.fail(
          new RunnerFailed({ message: "No session runner on this worker" }),
        ),
      command: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      transcript: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      transcriptMessage: ({ session }) =>
        Effect.fail(new NotRunningHere({ session })),
      follow: ({ session }) => Stream.fail(new NotRunningHere({ session })),
      compact: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      stopLeft: () =>
        Effect.succeed({ refused: "No session runner on this worker" }),
      stop: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      interrupt: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      stopScript: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      rename: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      focus: ({ session }) => Effect.fail(new NotRunningHere({ session })),
      models: () =>
        Effect.fail(
          new RunnerFailed({ message: "No session runner on this worker" }),
        ),
      setModel: ({ session }) => Effect.fail(new NotRunningHere({ session })),
    }),
  );
}

/**
 * The third port: what a move asks of this machine (`worker.checkMove`,
 * `worker.packSession` and `worker.unpackSession`). Where OpenCode is a tool
 * it's W-Moves' implementation over this machine's OpenCode and git;
 * elsewhere it says it can't.
 */
export class SessionMover extends Context.Service<
  SessionMover,
  {
    readonly check: (
      input: MoveCheck,
    ) => Effect.Effect<Checked, MoveStepFailed>;
    readonly pack: (
      input: PackRequest,
    ) => Effect.Effect<Packed, MoveStepFailed>;
    readonly unpack: (
      input: UnpackRequest,
    ) => Effect.Effect<Unpacked, MoveStepFailed>;
  }
>()("@upkeep/worker/runtime/Ports/SessionMover") {
  /** No mover: a move can't pack or land anything here. */
  static readonly layerNone = Layer.sync(SessionMover, () => {
    const none = Effect.fail(
      new MoveStepFailed({
        message: "This machine has no OpenCode to move sessions with",
      }),
    );

    return SessionMover.of({
      check: () => none,
      pack: () => none,
      unpack: () => none,
    });
  });
}

export class Door extends Context.Service<
  Door,
  {
    readonly send: (
      input: KeyedInboxSend,
    ) => Effect.Effect<InboxSent, InboxUnreachable>;
    readonly withdraw: (
      input: InboxWithdraw,
    ) => Effect.Effect<void, InboxUnreachable>;
  }
>()("@upkeep/worker/runtime/Ports/Door") {
  /** No door: every send and withdraw fails `InboxUnreachable`. */
  static readonly layerNone = Layer.succeed(
    Door,
    Door.of({
      send: () =>
        Effect.fail(
          new InboxUnreachable({ message: "No Inbox door on this worker" }),
        ),
      withdraw: () =>
        Effect.fail(
          new InboxUnreachable({ message: "No Inbox door on this worker" }),
        ),
    }),
  );
}
