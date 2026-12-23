/**
 * The sessions' shapes: every agent session with its role, owner chain, why
 * it's running and the model profile it runs on. A session's owner comes
 * from its parent session, its work, or the run that started it (the run's
 * `coordinator`). One with none of those is General's, flagged
 * as unowned, never guessed.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  Instant,
  Json,
  MachineId,
  RepoSlug,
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

/**
 * A model profile, written `<provider>/<id>#<variant>`, such as
 * `github-copilot/claude-opus-5.6#high`. The variant is optional.
 */
export const Profile = Schema.String.check(
  Schema.isPattern(/^[^/#\s]+\/[^#\s]+(#[^#\s]+)?$/),
).pipe(Schema.brand("Profile"));

export type Profile = typeof Profile.Type;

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

/** A percentage of the context window used, 0 to 100. */
export const ContextPct = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 100 }),
);

/** Why a session moved to the next model in its list. */
export const MoveReason = Schema.Literals(["limit", "context", "provider"]);

export type MoveReason = typeof MoveReason.Type;

/** The last time a failure moved a session down its list, for the session view; every move is also a row in the Log. */
export const Moved = Schema.Struct({
  from: Profile,
  to: Profile,
  reason: MoveReason,
  at: Instant,
  /** When the model it left is usable again, for a limit. */
  backAt: Schema.optionalKey(Instant),
});

export interface Moved extends Schema.Schema.Type<typeof Moved> {}

export const Session = Schema.Struct({
  id: SessionId,
  title: Schema.String,
  role: Role,
  owner: Owner,
  /** Why it was started, in a line. */
  why: Schema.String,
  /** Why it's still there, when it's waiting or idle. */
  until: Schema.optionalKey(Schema.String),
  profile: Profile,
  /** The list it was started from, resolved for its role, owner and repository; absent on a session Upkeep didn't start. */
  models: Schema.optionalKey(Schema.NonEmptyArray(Profile)),
  /** Where `profile` sits in `models`, from 0; absent when it was switched to a model that isn't in the list. */
  position: Schema.optionalKey(Schema.Int),
  /** The last move down `models` a failure made; absent when it never moved. */
  moved: Schema.optionalKey(Moved),
  machine: MachineId,
  runner: Runner,
  directory: Schema.String,
  state: SessionState,
  startedAt: Instant,
  endedAt: Schema.optionalKey(Instant),
  /** The session this one replaced, after a fresh-session handover. */
  replaces: Schema.optionalKey(SessionId),
  /** The tool or step it's on now, from what the worker observed (release-17: 3b). */
  activity: Schema.optionalKey(Schema.String),
  /** How much of its context window it has used, 0 to 100. */
  contextPct: Schema.optionalKey(ContextPct),
  /** When it entered its current state, from the worker's observations; the left column counts a turn from here, not from `startedAt`. */
  stateSince: Schema.optionalKey(Instant),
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

/** Renames a session; the title is trimmed and can't be empty. */
export const Rename = Schema.Struct({
  session: SessionId,
  title: Schema.Trim.pipe(Schema.check(Schema.isNonEmpty())),
});

export interface Rename extends Schema.Schema.Type<typeof Rename> {}

/**
 * A model OpenCode runs, as a session switches to it: the provider, the model
 * and the optional variant (its reasoning effort). The parts are what a
 * `Profile` can hold, so a ref always joins into one.
 */
export const ModelRef = Schema.Struct({
  providerID: Schema.String.check(Schema.isPattern(/^[^/#\s]+$/)),
  id: Schema.String.check(Schema.isPattern(/^[^#\s]+$/)),
  variant: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[^#\s]+$/)),
  ),
});

export interface ModelRef extends Schema.Schema.Type<typeof ModelRef> {}

/** The profile a model ref makes: `<provider>/<id>#<variant>`. */
export const profileOf = (model: ModelRef): Profile =>
  Profile.make(
    `${model.providerID}/${model.id}${model.variant === undefined ? "" : `#${model.variant}`}`,
  );

/** A model a machine's OpenCode offers, with what the picker orders and labels it by. */
export const ModelInfo = Schema.Struct({
  providerID: Schema.String,
  providerName: Schema.String,
  id: Schema.String,
  name: Schema.String,
  variants: Schema.Array(Schema.String),
  /** Starred in OpenCode on that machine. */
  favorite: Schema.Boolean,
  /** Used lately there, and not a favourite. */
  recent: Schema.Boolean,
  /** The variant last used with it there, when it still has it. */
  preferredVariant: Schema.NullOr(Schema.String),
  /** What it can hold, from OpenCode's own model list: the window, and the input cap when it has a smaller one. Absent when OpenCode doesn't say. */
  limit: Schema.optionalKey(
    Schema.Struct({
      context: Schema.Finite,
      input: Schema.optionalKey(Schema.Finite),
    }),
  ),
});

export interface ModelInfo extends Schema.Schema.Type<typeof ModelInfo> {}

/** Where a list of models comes from: a session's machine, or a machine by name. */
export const ModelSource = Schema.Union([
  Schema.Struct({ session: SessionId }),
  Schema.Struct({ machine: MachineId }),
]);

export type ModelSource = typeof ModelSource.Type;

/** Switches a session to a model, from its next message on. */
export const SetModel = Schema.Struct({
  session: SessionId,
  model: ModelRef,
});

export interface SetModel extends Schema.Schema.Type<typeof SetModel> {}

/**
 * Brings a session to the front in a Herdr window. `on` is the machine whose
 * window it opens in; left out, the server picks one.
 */
export const Focus = Schema.Struct({
  session: SessionId,
  on: Schema.optionalKey(MachineId),
});

export interface Focus extends Schema.Schema.Type<typeof Focus> {}

/** Where a session was brought to the front, and whether that opened it afresh rather than focusing what was open. */
export const Focused = Schema.Struct({
  machine: MachineId,
  opened: Schema.Boolean,
});

export interface Focused extends Schema.Schema.Type<typeof Focused> {}

/**
 * Follows a session's transcript. `live` also streams the reply as it is
 * written, as rewrites of one message under its id; left out, a message
 * arrives once, when it's complete (release-17: 3a).
 */
export const FollowSession = Schema.Struct({
  session: SessionId,
  live: Schema.optionalKey(Schema.Boolean),
});

export interface FollowSession extends Schema.Schema.Type<
  typeof FollowSession
> {}

export const SessionFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  machine: Schema.optionalKey(MachineId),
  states: Schema.optionalKey(Schema.Array(SessionState)),
  flagged: Schema.optionalKey(Schema.Boolean),
  run: Schema.optionalKey(RunId),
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
  /** Where the session runs, as the linking plugin sees it. */
  machine: MachineId,
  runner: Runner,
  directory: Schema.String,
  title: Schema.optionalKey(Schema.String),
  /** The folder's GitHub repository, which places a session nothing else owns. */
  repo: Schema.optionalKey(RepoSlug),
});

export interface Link extends Schema.Schema.Type<typeof Link> {}

/**
 * Wakes a session with a message. An FYI never wakes; this is for real asks.
 * `worker`: one of the coordinator's worker sessions went idle, is waiting on
 * him, or ended. `permission`: he allowed a permission always or for a scope,
 * so the coordinator makes the wider config change. `held`: a new failure,
 * permission, unowned-session or asks-you item, with its title, summary and
 * id, so the coordinator says what broke and proposes or makes the fix.
 * `model`: the session's own model failed and Upkeep moved it or retried, so
 * it carries on.
 */
export const Wake = Schema.Struct({
  session: SessionId,
  reason: Schema.Literals([
    "reply",
    "handover",
    "ask",
    "permission",
    "check",
    "review-findings",
    "wiki-change",
    "worker",
    "held",
    "model",
  ]),
  message: Schema.String,
});

export interface Wake extends Schema.Schema.Type<typeof Wake> {}

/**
 * An image a user message carried, as one of its `parts`: the bytes in base64,
 * and where its `[Image N]` stands in the message's text (a span of it).
 */
export const ImagePart = Schema.Struct({
  type: Schema.Literal("image"),
  mime: Schema.String,
  name: Schema.String,
  data: Schema.String,
  mention: Schema.optionalKey(
    Schema.Struct({ start: Schema.Finite, end: Schema.Finite }),
  ),
});

export interface ImagePart extends Schema.Schema.Type<typeof ImagePart> {}

/** One message in a session's transcript, as OpenCode keeps it. */
export const TranscriptMessage = Schema.Struct({
  id: Schema.NonEmptyString,
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String,
  /** Tool calls and other parts, as OpenCode gives them. */
  parts: Schema.optionalKey(Json),
  /**
   * The sessions this message's tool calls started (a subagent's own session),
   * so the chat can place and link each agent card where it began
   * (release-17: 3c).
   */
  children: Schema.optionalKey(Schema.Array(SessionId)),
  at: Instant,
});

export interface TranscriptMessage extends Schema.Schema.Type<
  typeof TranscriptMessage
> {}

/** Reads a transcript recent first: messages before `before`, at most `limit`. */
export const ReadTranscript = Schema.Struct({
  session: SessionId,
  before: Schema.optionalKey(Schema.NonEmptyString),
  limit: Schema.Int,
});

export interface ReadTranscript extends Schema.Schema.Type<
  typeof ReadTranscript
> {}

export const Transcript = Schema.Struct({
  session: SessionId,
  messages: Schema.Array(TranscriptMessage),
  next: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Transcript extends Schema.Schema.Type<typeof Transcript> {}

/** The most one attached file holds, decoded: 10 MiB. */
export const maxAttachmentBytes = 10 * 1024 * 1024;

/** The most one message's attachments hold together, decoded: 25 MiB. */
export const maxAttachmentsBytes = 25 * 1024 * 1024;

const base64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The bytes base64 text decodes to, without decoding it. */
export const base64Bytes = (data: string) =>
  Math.floor((data.length * 3) / 4) -
  (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

/** A file or image attached to a message, its bytes base64 (release-17: 2a). */
export const Attachment = Schema.Struct({
  name: Schema.NonEmptyString,
  mime: Schema.NonEmptyString,
  data: Schema.String.check(
    Schema.makeFilter((data) =>
      data.length % 4 !== 0 || !base64.test(data)
        ? "An attachment's data is base64"
        : base64Bytes(data) > maxAttachmentBytes
          ? `An attachment holds at most ${maxAttachmentBytes} bytes`
          : undefined,
    ),
  ),
});

export interface Attachment extends Schema.Schema.Type<typeof Attachment> {}

export const Attachments = Schema.Array(Attachment).check(
  Schema.makeFilter((attachments) =>
    attachments.reduce((total, each) => total + base64Bytes(each.data), 0) >
    maxAttachmentsBytes
      ? `A message's attachments hold at most ${maxAttachmentsBytes} bytes together`
      : undefined,
  ),
);

/** A message he sends a session from the dashboard or CLI. */
export const Say = Schema.Struct({
  /** Repeating a key sends nothing new. */
  key: Schema.NonEmptyString,
  session: SessionId,
  /** Empty only when attachments come with it. */
  text: Schema.String,
  attachments: Schema.optionalKey(Attachments),
  /** Interrupt the turn that's running and send this now, rather than after it (release-17: 2c). */
  steer: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((say) =>
    say.text === "" && (say.attachments ?? []).length === 0
      ? "Say something, or attach a file"
      : undefined,
  ),
);

export interface Say extends Schema.Schema.Type<typeof Say> {}

/** A change the worker saw on a running session. */
export const Observed = Schema.Struct({
  session: SessionId,
  state: SessionState,
  until: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  /** The tool or step it's on now; left out when it isn't on one (release-17: 3b). */
  activity: Schema.optionalKey(Schema.String),
  contextPct: Schema.optionalKey(ContextPct),
});

export interface Observed extends Schema.Schema.Type<typeof Observed> {}

/**
 * A turn that failed on its model's provider, as OpenCode's
 * `session.execution.failed` reports it: its error type (`provider.quota`,
 * `provider.rate-limit`, `provider.transport`, and so on), message, HTTP
 * status and response body when it has them, and how long to wait when the
 * provider said. The server sorts it; the worker only carries it.
 */
export const Failed = Schema.Struct({
  session: SessionId,
  type: Schema.String,
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  body: Schema.optionalKey(Schema.String),
  retryAfterMs: Schema.optionalKey(Schema.Int),
});

export interface Failed extends Schema.Schema.Type<typeof Failed> {}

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
    "run-unknown",
    "conflict",
  ]),
  message: Schema.String,
}) {}

/** No connected machine can run the session. */
export class NoRunner extends Schema.TaggedError<NoRunner>()("NoRunner", {
  runner: Schema.optionalKey(Runner),
  machine: Schema.optionalKey(MachineId),
}) {}

/** Herdr or hc refused to bring a session to the front; `message` says why, for the person to read. */
export class FocusFailed extends Schema.TaggedError<FocusFailed>()(
  "FocusFailed",
  { message: Schema.String },
) {}

/**
 * The session's machine runs a worker too old to list or switch models; it
 * needs updating first. Nothing was changed.
 */
export class WorkerOutdated extends Schema.TaggedError<WorkerOutdated>()(
  "WorkerOutdated",
  { machine: MachineId, message: Schema.String },
) {}

export class SessionEnded extends Schema.TaggedError<SessionEnded>()(
  "SessionEnded",
  { session: SessionId },
) {}
