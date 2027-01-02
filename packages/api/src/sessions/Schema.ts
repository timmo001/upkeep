/**
 * The sessions' shapes: every agent session with its role, owner chain, why
 * it's running and the model profile it runs on. A session's owner comes
 * from its parent session, its work, or the run that started it (the run's
 * `coordinator`). One with none of those is General's, flagged
 * as unowned, never guessed.
 */
import { Schema } from "effect";
import { RequestFile, RequestFileId } from "../files.ts";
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
  /** The provider's safeguards refused the reply. Its `reason` stays `provider`, which a client from before this reads. */
  blocked: Schema.optionalKey(Schema.Boolean),
  /** A save changed its list; nothing failed. Its `reason` stays `provider`, as above. */
  listed: Schema.optionalKey(Schema.Boolean),
  /** The model's provider isn't signed in on the session's computer. Its `reason` stays `provider`, as above. */
  signedOut: Schema.optionalKey(Schema.Boolean),
});

export interface Moved extends Schema.Schema.Type<typeof Moved> {}

/** A turn that failed with nothing to move or retry it: what the provider said, until a turn finishes. */
export const Stopped = Schema.Struct({
  message: Schema.String,
  at: Instant,
  blocked: Schema.optionalKey(Schema.Boolean),
});

export interface Stopped extends Schema.Schema.Type<typeof Stopped> {}

/** The copy of a session the server keeps, to carry it on without its machine: its conversation and its checkout's changes. */
export const SessionSnapshot = Schema.Struct({
  /** When the copy was taken; with no copy, when it was last tried. */
  at: Instant,
  /** The copy's size, 0 when there's none. */
  bytes: Schema.Int,
  /** Why the latest one couldn't be taken, leaving any earlier copy as it was. */
  skipped: Schema.optionalKey(Schema.String),
});

export interface SessionSnapshot extends Schema.Schema.Type<
  typeof SessionSnapshot
> {}

/**
 * Who ended a session and why: the user, an agent, Upkeep itself, or nobody, as
 * it was found gone from OpenCode. When is `endedAt`.
 */
export const Ended = Schema.Struct({
  by: Schema.Literals(["user", "agent", "upkeep", "gone"]),
  /** The agent's session and name, when `by` is `agent`. */
  session: Schema.optionalKey(SessionId),
  name: Schema.optionalKey(Schema.String),
  /** A few words, where there are some. */
  reason: Schema.optionalKey(Schema.String),
});

export interface Ended extends Schema.Schema.Type<typeof Ended> {}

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
  /** Set while its last turn failed and nothing carried it on. */
  stopped: Schema.optionalKey(Stopped),
  machine: MachineId,
  runner: Runner,
  directory: Schema.String,
  state: SessionState,
  startedAt: Instant,
  endedAt: Schema.optionalKey(Instant),
  /** Absent on one that ended before this was kept. */
  ended: Schema.optionalKey(Ended),
  /**
   * Set when it takes no messages, as `TakesNoMessages` says: a run's own
   * agent, or an OpenCode subagent. An older server leaves it out.
   */
  noMessages: Schema.optionalKey(Schema.Literals(["run", "subagent"])),
  /** The session this one replaced, after a fresh-session handover. */
  replaces: Schema.optionalKey(SessionId),
  /** The tool or step it's on now, from what the worker observed (release-17: 3b). */
  activity: Schema.optionalKey(Schema.String),
  /** How much of its context window it has used, 0 to 100. */
  contextPct: Schema.optionalKey(ContextPct),
  /** When it entered its current state, from the worker's observations; the left column counts a turn from here, not from `startedAt`. */
  stateSince: Schema.optionalKey(Instant),
  /** Set while the server holds a copy from the machine it's on, or was told why it couldn't. */
  snapshot: Schema.optionalKey(SessionSnapshot),
  /** Set beside `snapshot` while something is kept to send it: an idle one is carried on only then. */
  kept: Schema.optionalKey(Schema.Boolean),
  /** Set while a move has it leaving `machine` for this one, so `machine` mustn't carry it on. */
  movingTo: Schema.optionalKey(MachineId),
  /**
   * A start with no session yet: the one it becomes `replaces` it. While it
   * waits for a machine with room, `machine` is only where it's likely to go;
   * once given one it's `starting` there.
   */
  queued: Schema.optionalKey(Schema.Boolean),
  /** Set when it named one machine and started on another. */
  wished: Schema.optionalKey(
    Schema.Struct({
      machine: MachineId,
      /** What was against it, as it reads after its name: `is full`. */
      why: Schema.String,
    }),
  ),
});

export interface Session extends Schema.Schema.Type<typeof Session> {}

/** A start no machine has been given yet. */
export const waitsForRoom = (session: {
  readonly queued?: boolean | undefined;
  readonly state: string;
}) => session.queued === true && session.state !== "starting";

export type Wished = NonNullable<Session["wished"]>;

/** What `start` answers: `hint` says where it started and why, when that isn't the machine named. It isn't part of the session, so nothing keeps it. */
export const Started = Schema.Struct({
  ...Session.fields,
  hint: Schema.optionalKey(Schema.String),
});

export interface Started extends Schema.Schema.Type<typeof Started> {}

/** Why a start must run on the machine it names. */
export const Need = Schema.Struct({
  what: Schema.Literals(["hardware", "service", "checkout"]),
  why: Schema.NonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description:
      "A plain sentence people will read, such as 'Needs it for the Android emulator.'",
  }),
});

export interface Need extends Schema.Schema.Type<typeof Need> {}

/** What `start` takes. */
export const StartSpec = Schema.Struct({
  title: Schema.NonEmptyString,
  role: Role,
  why: Schema.NonEmptyString,
  prompt: Schema.String,
  parent: Schema.optionalKey(SessionId),
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  coordinator: Schema.optionalKey(CoordinatorId),
  by: Schema.optionalKey(
    SessionId.annotate({
      description:
        "Filled in with the session that asks. With no parent, work, run or coordinator, what a coordinator's session starts is its coordinator's",
    }),
  ),
  machine: Schema.optionalKey(
    MachineId.annotate({
      description:
        "A wish: with no room there it starts on another machine that has some. Say needs if it can only run there",
    }),
  ),
  needs: Schema.optionalKey(
    Need.annotate({
      description:
        "Only with machine: it goes only there, and waits while it's full for 20 minutes at most",
    }),
  ),
  runner: Schema.optionalKey(Runner),
  directory: Schema.optionalKey(Schema.String),
  files: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "Full paths of files on this machine to send with the start, such as the brief, a spec or pictures",
    }),
  ),
});

export interface StartSpec extends Schema.Schema.Type<typeof StartSpec> {}

/** Whether a folder is one Upkeep made for a session with none of its own. */
export const isScratch = (directory: string) =>
  directory.includes("/upkeep/scratch/");

export const SessionRef = Schema.Struct({ session: SessionId });

export interface SessionRef extends Schema.Schema.Type<typeof SessionRef> {}

/** What `end` takes. */
export const EndSession = Schema.Struct({
  session: SessionId,
  /** Why, in a few words. */
  reason: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  ),
  /** The session an agent ends it from, which the plugin and the CLI stamp. */
  by: Schema.optionalKey(SessionId),
  /** Asks for what it left running, which the CLI stamps. Without it the answer is empty, as a client from before it expects. */
  leftRunning: Schema.optionalKey(Schema.Boolean),
});

export interface EndSession extends Schema.Schema.Type<typeof EndSession> {}

/** A command an ended agent left running. */
export const LeftRunning = Schema.Struct({
  /** The group it runs in, such as `agent-command-<pid>-<time>.scope`. */
  group: Schema.String,
  /** Systemd's InvocationID, which stopping it takes. A worker from before leaves it out. */
  invocation: Schema.optionalKey(Schema.String),
  /** The machine's name, which the server adds. */
  machine: Schema.optionalKey(Schema.String),
  command: Schema.String,
  since: Schema.optionalKey(Instant),
  /** In bytes. */
  memory: Schema.optionalKey(Schema.Number),
});

export interface LeftRunning extends Schema.Schema.Type<typeof LeftRunning> {}

/** Stops a command an ended agent left running. */
export const StopLeft = Schema.Struct({
  /** The machine's name or id. */
  machine: Schema.NonEmptyString,
  group: Schema.NonEmptyString,
  /** The InvocationID given with the group: a new command under an old name has another. */
  invocation: Schema.NonEmptyString,
  /** Why, in a few words. */
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  /** The session an agent stops it from, which the plugin and the CLI stamp. */
  by: Schema.optionalKey(SessionId),
});

export interface StopLeft extends Schema.Schema.Type<typeof StopLeft> {}

export const StoppedLeft = Schema.Struct({
  command: Schema.String,
  /** It didn't end when asked, and was forced after a minute. */
  forced: Schema.Boolean,
});

export interface StoppedLeft extends Schema.Schema.Type<typeof StoppedLeft> {}

export class LeftNotStopped extends Schema.TaggedError<LeftNotStopped>()(
  "LeftNotStopped",
  { message: Schema.String },
) {}

/** What `end` answers with: nothing, unless asked and something was left. */
export const EndAnswer = Schema.UndefinedOr(
  Schema.Struct({ leftRunning: Schema.Array(LeftRunning) }),
);

export type EndAnswer = typeof EndAnswer.Type;

/** A machine's times and limits for what its ended agents leave running. */
export const LeftLimits = Schema.Struct({
  /** Idle is under this share of one core, in percent, over `idleMinutes`. */
  idlePercent: Schema.Finite,
  idleMinutes: Schema.Finite,
  /** How long its agent has ended before an idle one is stopped. */
  endedMinutes: Schema.Finite,
  /** How long one is watched before it counts as still working. */
  busyMinutes: Schema.Finite,
  /** How long after SIGTERM before SIGKILL. */
  killSeconds: Schema.Finite,
  /** The processor time after which a working agent is asked whether its command is still needed. Left out, an hour. */
  tellSeconds: Schema.optionalKey(Schema.Finite),
});

export interface LeftLimits extends Schema.Schema.Type<typeof LeftLimits> {}

/** What an ended agent's command is still there to be done about; `resumed` is one a version before had paused, `slowed` only comes from its worker. */
export const LeftOutcome = Schema.Literals([
  "stopped",
  "slowed",
  "resumed",
  "left",
  "asked",
]);

export type LeftOutcome = typeof LeftOutcome.Type;

/** One left-over, for its Log row. */
export const LeftReport = Schema.Struct({
  session: Schema.optionalKey(SessionId),
  group: Schema.String,
  /** Systemd's InvocationID, which tells a new unit from an old one of its name. */
  invocation: Schema.optionalKey(Schema.String),
  outcome: LeftOutcome,
  command: Schema.String,
  /** Why, where the outcome alone doesn't say. */
  why: Schema.optionalKey(Schema.String),
  /** Seconds of processor it has used. */
  processor: Schema.optionalKey(Schema.Finite),
  /** The most memory it has held, in bytes. */
  memory: Schema.optionalKey(Schema.Finite),
  /** The file its output is kept in. */
  output: Schema.optionalKey(Schema.String),
});

export interface LeftReport extends Schema.Schema.Type<typeof LeftReport> {}

/** What a worker asks each minute it has agents' commands running, and what it did. */
export const LeftOvers = Schema.Struct({
  machine: MachineId,
  /** The sessions the groups belong to, and those they're subagents of. */
  sessions: Schema.Array(SessionId),
  reports: Schema.Array(LeftReport),
  /** Ended agents' commands for their coordinators to look at, all of one look together. */
  asks: Schema.optionalKey(Schema.Array(LeftReport)),
  /** Working agents' own commands that have used a lot of processor, each sent once. */
  long: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        session: SessionId,
        command: Schema.String,
        /** Seconds of processor. */
        processor: Schema.Finite,
        /** The subagent of `session` whose command it is, where it isn't its own. */
        of: Schema.optionalKey(SessionId),
        /** Which command it is, so it's asked about once. A worker from before leaves both out. */
        group: Schema.optionalKey(Schema.String),
        invocation: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

export interface LeftOvers extends Schema.Schema.Type<typeof LeftOvers> {}

export const LeftAnswer = Schema.Struct({
  limits: LeftLimits,
  /** Only a worker from before reads it, and needs it there. */
  full: Schema.Boolean,
  /** Says `asks` are taken, which a server from before doesn't. */
  asks: Schema.optionalKey(Schema.Boolean),
  /** Those of the sessions asked about that the server knows, with `endedAt` only once the agent has ended and nothing carries it on. */
  agents: Schema.Array(
    Schema.Struct({
      session: SessionId,
      /** Upkeep started it. Without this it was only linked, so what it runs is left alone. */
      started: Schema.optionalKey(Schema.Boolean),
      endedAt: Schema.optionalKey(Instant),
    }),
  ),
});

export interface LeftAnswer extends Schema.Schema.Type<typeof LeftAnswer> {}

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

/** What a subagent may start on: the session it is started from, and the role its agent is. */
export const SubagentModels = Schema.Struct({
  parent: SessionId,
  role: Role,
});

export interface SubagentModels extends Schema.Schema.Type<
  typeof SubagentModels
> {}

/** Switches a session to a model, from the next step of a turn under way or the next time it runs. */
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
 * Follows a session's transcript. A message arrives as it lands, and again
 * under its id whenever it changes, until it's finished. `after` is the newest
 * message the caller holds with nothing unfinished before it: the follow sends
 * what came later, and left out it starts where the transcript stands. `live`
 * also streams the reply as it is written, as rewrites of it (release-17: 3a).
 */
export const FollowSession = Schema.Struct({
  session: SessionId,
  live: Schema.optionalKey(Schema.Boolean),
  after: Schema.optionalKey(Schema.NonEmptyString),
  /** As `ReadTranscript`'s. */
  brief: Schema.optionalKey(Schema.Boolean),
});

export interface FollowSession extends Schema.Schema.Type<
  typeof FollowSession
> {}

/** Whether the id is a waiting start's: what it launches as is another session, naming it in `replaces`. */
export const waitingStart = (id: string) => id.startsWith("wait_");

export const SessionFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  machine: Schema.optionalKey(MachineId),
  states: Schema.optionalKey(Schema.Array(SessionState)),
  flagged: Schema.optionalKey(Schema.Boolean),
  run: Schema.optionalKey(RunId),
  /** The sessions that took over from this one. */
  replaces: Schema.optionalKey(SessionId),
  /** Every session still going, and those that ended at this moment or after it. */
  since: Schema.optionalKey(Instant),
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
  /** The model OpenCode created the session on, when the plugin knows it. */
  profile: Schema.optionalKey(Profile),
  /** The subagent call that made it named that model, so a changed list doesn't move it. */
  named: Schema.optionalKey(Schema.Boolean),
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

/** A file a user message carried, as one of its `parts`; the server has it under `id`. */
export const FilePart = Schema.Struct({
  type: Schema.Literal("file"),
  id: RequestFileId,
  name: Schema.String,
  mime: Schema.String,
  /** Its size as the message says it, such as `2.1 MiB`. */
  size: Schema.String,
});

export interface FilePart extends Schema.Schema.Type<typeof FilePart> {}

/** A slash command as it was typed: its name without the slash, and the words after it. */
export const TypedCommand = Schema.Struct({
  name: Schema.NonEmptyString,
  text: Schema.String,
});

export interface TypedCommand extends Schema.Schema.Type<typeof TypedCommand> {}

/** The most pictures and videos of one message the server keeps. */
export const maxMessageMedia = 12;

/** Why a picture or video a message points at wasn't kept. */
const notKept = ["refused", "too-big", "missing"] as const;

/** A link or picture's target, exactly as the message wrote it, before any decoding. */
const MediaPath = Schema.NonEmptyString.check(Schema.isMaxLength(4096));

/**
 * What became of one picture or video a message points at: `kept` comes with
 * the `file` the server holds, and `gone` is one it kept for its 30 days.
 */
export const MessageMedia = Schema.Struct({
  path: MediaPath,
  status: Schema.Literals(["kept", ...notKept, "gone"]),
  file: Schema.optionalKey(RequestFile),
});

export interface MessageMedia extends Schema.Schema.Type<typeof MessageMedia> {}

export const RecordedMedia = Schema.Union([
  Schema.Struct({
    path: MediaPath,
    status: Schema.Literal("kept"),
    /** An upload of the worker's own token. */
    file: RequestFileId,
  }),
  Schema.Struct({ path: MediaPath, status: Schema.Literals(notKept) }),
]);

export type RecordedMedia = typeof RecordedMedia.Type;

/** A worker's account of one message's pictures and videos; the first one for a path stands. */
export const RecordMedia = Schema.Struct({
  session: SessionId,
  message: Schema.NonEmptyString,
  media: Schema.Array(RecordedMedia).check(Schema.isMaxLength(maxMessageMedia)),
});

export interface RecordMedia extends Schema.Schema.Type<typeof RecordMedia> {}

/** What the user wrote to an agent, as a message carried it to the agent's coordinator. */
export const ToldWords = Schema.Struct({
  session: SessionId,
  title: Schema.String,
  text: Schema.String,
});

export interface ToldWords extends Schema.Schema.Type<typeof ToldWords> {}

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
  /** The skills a user message was sent with. */
  skills: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ id: Schema.NonEmptyString, name: Schema.String }),
    ),
  ),
  /**
   * The command that made this message, filled in by the server: `text` is
   * what it expanded to.
   */
  command: Schema.optionalKey(TypedCommand),
  /**
   * What the user wrote to agents that this message of theirs carried in front,
   * filled in by the server: `text` is then only what was typed.
   */
  told: Schema.optionalKey(Schema.Array(ToldWords)),
  /**
   * The pictures and videos a reply points at on its machine, filled in by
   * the server once the worker has sent them.
   */
  media: Schema.optionalKey(Schema.Array(MessageMedia)),
  /** The `<provider>/<id>` that wrote a reply; left out by an older worker. */
  model: Schema.optionalKey(Schema.String),
  /** What the turn failed with, from OpenCode's record; left out by an older worker. */
  error: Schema.optionalKey(
    Schema.Struct({ type: Schema.String, message: Schema.String }),
  ),
  /** A reply still being written, which will arrive again. A finished message has no such field. */
  unfinished: Schema.optionalKey(Schema.Literal(true)),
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
  /**
   * Long tool results and inputs come cut to their ends with their whole
   * `size`, and held pictures and files without their data.
   */
  brief: Schema.optionalKey(Schema.Boolean),
});

export interface ReadTranscript extends Schema.Schema.Type<
  typeof ReadTranscript
> {}

/** One message, whole. */
export const ReadMessage = Schema.Struct({
  session: SessionId,
  message: Schema.NonEmptyString,
});

export interface ReadMessage extends Schema.Schema.Type<typeof ReadMessage> {}

export const Transcript = Schema.Struct({
  session: SessionId,
  messages: Schema.Array(TranscriptMessage),
  next: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Transcript extends Schema.Schema.Type<typeof Transcript> {}

/** A message he sends a session from the dashboard or CLI. */
export const Say = Schema.Struct({
  /**
   * Repeating a key sends nothing new. A key that is an OpenCode message id
   * (`msg_…`) is the message's id too, so the transcript names it.
   */
  key: Schema.NonEmptyString,
  session: SessionId,
  /** Empty only when files or skills come with it. */
  text: Schema.String,
  /** Files the caller already sent to `requestFilesPath` (`files.ts`). */
  files: Schema.optionalKey(Schema.Array(RequestFileId)),
  /** Ids of the skills that go with it, as `sessions.catalog` names them. */
  skills: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Interrupt the turn that's running and send this now, rather than after it (release-17: 2c). */
  steer: Schema.optionalKey(Schema.Boolean),
  /** The session an agent says it from, which the plugin and the CLI stamp; the session then hears which agent it is. */
  by: Schema.optionalKey(SessionId),
}).check(
  Schema.makeFilter((say) =>
    say.text === "" &&
    (say.files ?? []).length === 0 &&
    (say.skills ?? []).length === 0
      ? "Say something, or attach a file or a skill"
      : undefined,
  ),
);

export interface Say extends Schema.Schema.Type<typeof Say> {}

/** A slash command to run in a session, from the dashboard or CLI. */
export const RunCommand = Schema.Struct({
  /** Repeating a key runs nothing new. */
  key: Schema.NonEmptyString,
  session: SessionId,
  /** The command's name, without the slash. */
  name: Schema.NonEmptyString,
  /** Its arguments, "" for none. */
  text: Schema.String,
  files: Schema.optionalKey(Schema.Array(RequestFileId)),
  skills: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Interrupt the turn that's running first. */
  steer: Schema.optionalKey(Schema.Boolean),
  /** The session an agent runs it from, which the CLI stamps; an agent's command is refused. */
  by: Schema.optionalKey(SessionId),
});

export interface RunCommand extends Schema.Schema.Type<typeof RunCommand> {}

export const Commanded = Schema.Struct({
  /** The id of the message the command made in the session's transcript; absent when it made none there. */
  message: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Commanded extends Schema.Schema.Type<typeof Commanded> {}

/** A slash command a chat offers. */
export const CatalogCommand = Schema.Struct({
  name: Schema.NonEmptyString,
  /** What a menu calls it, when that isn't `/name`. */
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  /** The MCP server whose prompt it is; a menu groups them under it. */
  server: Schema.optionalKey(Schema.String),
  /** Its template takes arguments by position, `$1`, so it splits what it's given; an older worker never says. */
  positional: Schema.optionalKey(Schema.Boolean),
});

export interface CatalogCommand extends Schema.Schema.Type<
  typeof CatalogCommand
> {}

export const CatalogSkill = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

export interface CatalogSkill extends Schema.Schema.Type<typeof CatalogSkill> {}

export const CatalogAgent = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  mode: Schema.Literals(["primary", "subagent", "all"]),
  description: Schema.optionalKey(Schema.String),
});

export interface CatalogAgent extends Schema.Schema.Type<typeof CatalogAgent> {}

export const CatalogReference = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

export interface CatalogReference extends Schema.Schema.Type<
  typeof CatalogReference
> {}

/** What a machine's OpenCode lists for one folder, the skills its agent may not use left out. */
export const Listed = Schema.Struct({
  commands: Schema.Array(CatalogCommand),
  skills: Schema.Array(CatalogSkill),
  agents: Schema.Array(CatalogAgent),
  references: Schema.Array(CatalogReference),
});

export interface Listed extends Schema.Schema.Type<typeof Listed> {}

/** What Upkeep does itself that a chat's command list offers. */
export const UpkeepAction = Schema.Literals([
  "compact",
  "fresh",
  "rename",
  "export",
]);

export type UpkeepAction = typeof UpkeepAction.Type;

/** What a chat's box can offer: `Listed` as the chat keeps it, with Upkeep's own actions. */
export const Catalog = Schema.Struct({
  ...Listed.fields,
  actions: Schema.Array(UpkeepAction),
});

export interface Catalog extends Schema.Schema.Type<typeof Catalog> {}

/** Whose catalogue: a session's, or a coordinator's whether or not it has one running. */
export const CatalogSource = Schema.Union([
  Schema.Struct({ session: SessionId }),
  Schema.Struct({ coordinator: CoordinatorId }),
]);

export type CatalogSource = typeof CatalogSource.Type;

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

/** A worker found a session's running script stuck, and what it saw. */
export const ScriptStuck = Schema.Struct({
  session: SessionId,
  /** The running `execute` part, to check it's still the one before stopping it. */
  script: Schema.NonEmptyString,
  seen: Schema.NonEmptyString,
});

export interface ScriptStuck extends Schema.Schema.Type<typeof ScriptStuck> {}

/** A worker couldn't tell a session to carry on after OpenCode restarted. */
export const NudgeFailed = Schema.Struct({
  session: SessionId,
  error: Schema.String,
});

export interface NudgeFailed extends Schema.Schema.Type<typeof NudgeFailed> {}

export const Fresh = Schema.Struct({
  session: SessionId,
  handover: Schema.NonEmptyString,
});

export interface Fresh extends Schema.Schema.Type<typeof Fresh> {}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  { session: SessionId },
) {}

/** A failed look at one message: it isn't there, or isn't one a chat shows. */
export class MessageNotFound extends Schema.TaggedError<MessageNotFound>()(
  "MessageNotFound",
  { session: SessionId, message: Schema.NonEmptyString },
) {}

/**
 * A follow's `after` is further back than it reads, or no longer in the
 * session: the caller reads a fresh page and follows from that.
 */
export class AfterNotFound extends Schema.TaggedError<AfterNotFound>()(
  "AfterNotFound",
  { session: SessionId, after: Schema.NonEmptyString },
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
  /** The coordinator's machines, none of which could take it. */
  tried: Schema.optionalKey(Schema.Array(MachineId)),
  /** Why a run's agent couldn't be placed on its machine, for the person to read. */
  why: Schema.optionalKey(Schema.String),
}) {}

/** Herdr or hc refused to bring a session to the front; `message` says why, for the person to read. */
export class FocusFailed extends Schema.TaggedError<FocusFailed>()(
  "FocusFailed",
  { message: Schema.String },
) {}

/**
 * The session's machine runs a worker too old to list or switch models, or to
 * list or run commands; it needs updating first. Nothing was changed.
 */
export class WorkerOutdated extends Schema.TaggedError<WorkerOutdated>()(
  "WorkerOutdated",
  { machine: MachineId, message: Schema.String },
) {}

export class SessionEnded extends Schema.TaggedError<SessionEnded>()(
  "SessionEnded",
  { session: SessionId },
) {}

/**
 * A run's own agent takes no messages, as Upkeep reads its answer, and nor does
 * an OpenCode subagent, as the reply would go to its parent in place of its
 * answer. It names the `run` or the `parent`. Nothing was sent.
 */
export class TakesNoMessages extends Schema.TaggedError<TakesNoMessages>()(
  "TakesNoMessages",
  {
    session: SessionId,
    run: Schema.optionalKey(RunId),
    parent: Schema.optionalKey(SessionId),
  },
) {}

/** An agent asked to end one the user wrote to and hasn't had an answer from; `message` has the words. */
export class UserUnanswered extends Schema.TaggedError<UserUnanswered>()(
  "UserUnanswered",
  { session: SessionId, message: Schema.String },
) {}

/** A send attached a skill its session's catalogue didn't return, or one to `/compact`, so nothing was sent. */
export class SkillsRefused extends Schema.TaggedError<SkillsRefused>()(
  "SkillsRefused",
  { message: Schema.String },
) {}

/** The session's OpenCode didn't run a command; `message` says why, for the person to read. */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()(
  "CommandFailed",
  { message: Schema.String },
) {}
