/**
 * The coordinators' shapes: the seven records with their descriptions and
 * remits, routing, and the messages they send each other (handovers, FYIs,
 * asks and replies). An FYI wakes nobody; a handover can be declined once,
 * with a reason, after which it goes to General.
 */
import { Schema } from "effect";
import { RequestFileId } from "../files.ts";
import { HeldKind } from "../held/Schema.ts";
import {
  CoordinatorId,
  HeldId,
  InboxThreadId,
  Instant,
  MachineId,
  MessageId,
  RepoSlug,
  SessionId,
  WikiPath,
  WorkId,
} from "../ids.ts";
import { Role, SessionState } from "../sessions/Schema.ts";
import { Stage, State as WorkState } from "../work/Schema.ts";

/** The coordinator whose repositories are work: what it holds is the user's work area, and every other coordinator's is personal. */
export const workCoordinator = CoordinatorId.make("home-assistant");

/** Takes what has no other coordinator. */
export const generalCoordinator = CoordinatorId.make("general");

/** Looks after the machines, and the rules that say what agents may do. */
export const machinesCoordinator = CoordinatorId.make("machines");

/**
 * Where the server reads what's installed of what a coordinator looks after,
 * all on its own machine: Upkeep's own build, the version a
 * server on a loopback address reports as `field` of its JSON, a pacman
 * package, or a Home Assistant update entity, which names the latest too.
 * `UpkeepMachines` keeps its name, as stored coordinators use it.
 */
export const Installed = Schema.TaggedUnion({
  UpkeepMachines: {},
  HttpJson: {
    url: Schema.String.check(
      Schema.isPattern(/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\S*$/),
    ),
    field: Schema.NonEmptyString,
  },
  Pacman: {
    package: Schema.String.check(
      Schema.isPattern(/^[a-z0-9@_+][a-z0-9@._+-]*$/),
    ),
  },
  HaUpdate: {
    entity: Schema.String.check(Schema.isPattern(/^update\.[a-z0-9_]+$/)),
  },
});

export type Installed = typeof Installed.Type;

/**
 * What a coordinator owns. Repositories and owner globs (`home-assistant/*`)
 * are the usual entries; a path entry owns one folder of a repository, as
 * System Bridge does Home Assistant Core's integration, and ranks above
 * owner globs.
 */
export const Remit = Schema.Struct({
  repos: Schema.Array(RepoSlug),
  ownerGlobs: Schema.Array(Schema.NonEmptyString),
  paths: Schema.Array(
    Schema.Struct({ repo: RepoSlug, path: Schema.NonEmptyString }),
  ),
  machines: Schema.Array(MachineId),
  topics: Schema.Array(Schema.NonEmptyString),
  /** The repository the status rows report on; the first of `repos` when left out. */
  mainRepo: Schema.optionalKey(RepoSlug),
  /** How the Version row learns what's installed; without it, it names the latest release only. */
  installed: Schema.optionalKey(Installed),
});

export interface Remit extends Schema.Schema.Type<typeof Remit> {}

/** Why a checkpoint starts: a work item is done, the user pressed Start fresh, or the session is old. */
export const CheckpointReason = Schema.Literals([
  "work-done",
  "by-hand",
  "age",
]);

export type CheckpointReason = typeof CheckpointReason.Type;

/**
 * Where a coordinator is in its checkpoints: one asked for and not yet taken
 * (the coordinator has been told to save its state and start fresh), and
 * when the last one finished. `since` is when checkpoints began for it, so
 * work finished before then never starts one.
 */
export const Checkpoint = Schema.Struct({
  pending: Schema.optionalKey(
    Schema.Struct({ at: Instant, reason: CheckpointReason }),
  ),
  lastAt: Schema.optionalKey(Instant),
  since: Schema.optionalKey(Instant),
});

export interface Checkpoint extends Schema.Schema.Type<typeof Checkpoint> {}

export const Coordinator = Schema.Struct({
  id: CoordinatorId,
  name: Schema.NonEmptyString,
  description: Schema.String,
  remit: Remit,
  /** The session that is this coordinator now. */
  session: Schema.optionalKey(SessionId),
  state: Schema.Literals(["active", "retired"]),
  successor: Schema.optionalKey(CoordinatorId),
  checkpoint: Schema.optionalKey(Checkpoint),
  /** The machines its workers use, in order of preference. Left out or empty, any machine. */
  workerMachines: Schema.optionalKey(Schema.Array(MachineId)),
  /**
   * When it was put to sleep: `session` is then the one that was archived,
   * and anything sent to it starts a new one.
   */
  asleepAt: Schema.optionalKey(Instant),
});

export interface Coordinator extends Schema.Schema.Type<typeof Coordinator> {}

/** What to route: any of these, matched in the order `route` ranks them. */
export const RouteSubject = Schema.Struct({
  work: Schema.optionalKey(WorkId),
  coordinator: Schema.optionalKey(CoordinatorId),
  repo: Schema.optionalKey(RepoSlug),
  path: Schema.optionalKey(Schema.String),
  machine: Schema.optionalKey(MachineId),
  topic: Schema.optionalKey(Schema.String),
});

export interface RouteSubject extends Schema.Schema.Type<typeof RouteSubject> {}

export const RouteRule = Schema.Literals([
  "open-work",
  "named",
  "repo",
  "repo-path",
  "owner-glob",
  "machine",
  "topic",
  "general",
]);

export type RouteRule = typeof RouteRule.Type;

export const Routed = Schema.Struct({
  coordinator: CoordinatorId,
  by: RouteRule,
});

export interface Routed extends Schema.Schema.Type<typeof Routed> {}

export const MessageKind = Schema.Literals(["handover", "fyi", "ask", "reply"]);

export type MessageKind = typeof MessageKind.Type;

export const MessageState = Schema.Literals([
  "open",
  "accepted",
  "declined",
  "bounced",
  "answered",
]);

export type MessageState = typeof MessageState.Type;

/** Coordinator talk. Each one is also a log row. */
export const Message = Schema.Struct({
  id: MessageId,
  kind: MessageKind,
  from: CoordinatorId,
  to: CoordinatorId,
  work: Schema.optionalKey(WorkId),
  body: Schema.String,
  /** Wiki pages the handover carries updates to. */
  wiki: Schema.Array(WikiPath),
  replyTo: Schema.optionalKey(MessageId),
  state: MessageState,
  declined: Schema.optionalKey(
    Schema.Struct({ by: CoordinatorId, reason: Schema.NonEmptyString }),
  ),
  read: Schema.Boolean,
  at: Instant,
});

export interface Message extends Schema.Schema.Type<typeof Message> {}

/** A piece of the coordinator's open work, as the brief lists it. */
export const BriefWork = Schema.Struct({
  id: WorkId,
  title: Schema.String,
  stage: Schema.optionalKey(Stage),
  state: WorkState,
  thread: Schema.optionalKey(InboxThreadId),
  updatedAt: Instant,
});

export interface BriefWork extends Schema.Schema.Type<typeof BriefWork> {}

/** A worker of the coordinator that's still there, and why. */
export const BriefWorker = Schema.Struct({
  id: SessionId,
  title: Schema.String,
  role: Role,
  state: SessionState,
  /** Why it's still there: what it's waiting on, else why it was started. */
  why: Schema.String,
  work: Schema.optionalKey(WorkId),
});

export interface BriefWorker extends Schema.Schema.Type<typeof BriefWorker> {}

export const TileState = Schema.Literals(["ok", "warn", "off"]);

export type TileState = typeof TileState.Type;

/** The most tiles a coordinator keeps: a status grid is a few facts, not a log. */
export const mostTiles = 12;

/** A link a tile may carry: a web address, since the dashboard opens it. */
const TileLink = Schema.NonEmptyString.check(
  Schema.isPattern(/^https?:\/\/\S+$/i),
);

/**
 * A `note` shows in the Notes list; a `running` tile is something running that
 * Upkeep doesn't see as a worker or a run, and joins the Running row.
 */
export const TileKind = Schema.Literals(["note", "running"]);

export type TileKind = typeof TileKind.Type;

/**
 * A status tile as a coordinator sets it: one short fact about its area,
 * beside its chat. `ttl` is how many seconds it lasts; past that it goes away,
 * so a "running" nobody refreshed doesn't mislead. Left out it is four hours.
 */
export const NewTile = Schema.Struct({
  label: Schema.Trim.pipe(
    Schema.check(Schema.isNonEmpty(), Schema.isMaxLength(40)),
  ),
  value: Schema.Trim.pipe(
    Schema.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  ),
  state: TileState,
  link: Schema.optionalKey(TileLink),
  ttl: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** A note when left out. */
  kind: Schema.optionalKey(TileKind),
});

export interface NewTile extends Schema.Schema.Type<typeof NewTile> {}

/** A tile as it's kept: when it was set, how long it lasts and who set it. */
export const Tile = Schema.Struct({
  label: Schema.NonEmptyString,
  value: Schema.NonEmptyString,
  state: TileState,
  link: Schema.optionalKey(Schema.NonEmptyString),
  ttl: Schema.Int,
  setAt: Instant,
  /** Upkeep fills the standard status rows itself for every coordinator; the coordinator can't replace those. */
  by: Schema.Literals(["coordinator", "server"]),
  kind: Schema.optionalKey(TileKind),
});

export interface Tile extends Schema.Schema.Type<typeof Tile> {}

/**
 * Replaces a coordinator's whole set of tiles with `tiles`, or, left out,
 * only reads them. Either way the answer is what the dashboard shows: the
 * server's rows for the coordinator first, then its own that still last.
 */
export const SetStatus = Schema.Struct({
  coordinator: CoordinatorId,
  tiles: Schema.optionalKey(
    Schema.Array(NewTile).check(Schema.isMaxLength(mostTiles)),
  ),
});

export interface SetStatus extends Schema.Schema.Type<typeof SetStatus> {}

export const BriefCommit = Schema.Struct({
  sha: Schema.NonEmptyString,
  subject: Schema.String,
});

export interface BriefCommit extends Schema.Schema.Type<typeof BriefCommit> {}

/**
 * What the scan of a repository's local checkout found: its branch,
 * worktrees and what isn't committed or pushed.
 */
export const ScannedCheckout = Schema.Struct({
  branch: Schema.String,
  worktrees: Schema.Array(
    Schema.Struct({ path: Schema.String, branch: Schema.String }),
  ),
  /** Uncommitted and untracked files in the checkout. */
  dirty: Schema.Int,
  /** Commits on its branch that its upstream doesn't have. */
  unpushed: Schema.Int,
});

export interface ScannedCheckout extends Schema.Schema.Type<
  typeof ScannedCheckout
> {}

export const BriefScan = Schema.Struct({
  machine: MachineId,
  ...ScannedCheckout.fields,
});

export interface BriefScan extends Schema.Schema.Type<typeof BriefScan> {}

/** A repository the coordinator has open work in. */
export const BriefRepo = Schema.Struct({
  repo: RepoSlug,
  /** Absent when the scan was unavailable. */
  scan: Schema.optionalKey(BriefScan),
  /** The builds the machines run that this repository's checkout contains. */
  versions: Schema.Array(
    Schema.Struct({ machine: MachineId, version: Schema.String }),
  ),
  pullRequests: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      state: Schema.String,
    }),
  ),
  /** On the default branch since the last checkpoint, newest first. */
  commits: Schema.Array(BriefCommit),
  /** Why the scan couldn't be had: the brief still arrives without it. */
  unavailable: Schema.optionalKey(Schema.String),
});

export interface BriefRepo extends Schema.Schema.Type<typeof BriefRepo> {}

/**
 * The brief the server builds at start and after every compaction or fresh
 * session, and the one text it renders to (`text`), which the session and
 * the plugin both print. The log is never in it; held items are current
 * state, so the coordinator's own open ones are.
 */
export const Brief = Schema.Struct({
  coordinator: Coordinator,
  /** The names of the machines its workers use, in order; left out, any machine. */
  workerMachines: Schema.optionalKey(Schema.Array(Schema.String)),
  others: Schema.Array(
    Schema.Struct({
      id: CoordinatorId,
      name: Schema.String,
      description: Schema.String,
    }),
  ),
  /** The coordinator's own state page, what it saved at its last checkpoint. */
  state: Schema.optionalKey(Schema.String),
  /** The user's decisions from the coordinator's own wiki page. */
  decisions: Schema.Array(
    Schema.Struct({ heading: Schema.String, text: Schema.String }),
  ),
  openWork: Schema.Array(BriefWork),
  workers: Schema.Array(BriefWorker),
  /** Each repository with open work, scanned. */
  repos: Schema.Array(BriefRepo),
  /** The other repositories in the remit that have commits since the checkpoint. */
  otherRepos: Schema.Array(
    Schema.Struct({ repo: RepoSlug, commits: Schema.Int }),
  ),
  lastCheckpointAt: Schema.optionalKey(Instant),
  /** The status rows on the coordinator's dashboard, the server's and the ones it set itself that still last. */
  status: Schema.optionalKey(Schema.Array(Tile)),
  othersOnRepos: Schema.Array(
    Schema.Struct({ work: WorkId, coordinator: CoordinatorId, repo: RepoSlug }),
  ),
  unreadMessages: Schema.Array(Message),
  /** The coordinator's own open held items, newest first, capped. */
  held: Schema.Array(
    Schema.Struct({
      id: HeldId,
      kind: HeldKind,
      title: Schema.String,
      at: Instant,
    }),
  ),
  /**
   * How many more of the coordinator's open held items there are than
   * `held` lists, when the cap cut it (release-17: 3e).
   */
  heldMore: Schema.optionalKey(Schema.Int),
  /** The remit's wiki pages: the user's decisions and fresh verified facts only. */
  wiki: Schema.Array(WikiPath),
  /** The stable prompt, with Coordinator: Upkeep's "Upkeep changes; it doesn't add". */
  prompt: Schema.String,
  /** The brief as the text a session starts with and gets again after a compaction. */
  text: Schema.String,
});

export interface Brief extends Schema.Schema.Type<typeof Brief> {}

export const CoordinatorRef = Schema.Struct({ coordinator: CoordinatorId });

export interface CoordinatorRef extends Schema.Schema.Type<
  typeof CoordinatorRef
> {}

export const UpdateCoordinator = Schema.Struct({
  coordinator: CoordinatorId,
  name: Schema.optionalKey(Schema.NonEmptyString),
  description: Schema.optionalKey(Schema.String),
  remit: Schema.optionalKey(Remit),
  /** Empty clears the list. */
  workerMachines: Schema.optionalKey(Schema.Array(MachineId)),
});

export interface UpdateCoordinator extends Schema.Schema.Type<
  typeof UpdateCoordinator
> {}

export const NewCoordinator = Schema.Struct({
  id: CoordinatorId,
  name: Schema.NonEmptyString,
  description: Schema.String,
  remit: Remit,
  workerMachines: Schema.optionalKey(Schema.Array(MachineId)),
});

export interface NewCoordinator extends Schema.Schema.Type<
  typeof NewCoordinator
> {}

export const Send = Schema.Struct({
  kind: Schema.Literals(["handover", "fyi", "ask"]),
  from: CoordinatorId,
  to: CoordinatorId,
  work: Schema.optionalKey(WorkId),
  body: Schema.NonEmptyString,
  wiki: Schema.optionalKey(Schema.Array(WikiPath)),
  /** Only for imported messages, which keep their original time. */
  at: Schema.optionalKey(Instant),
  /** The session a message comes from. A worker's message must carry it, stamped by the plugin or the CLI, for the server to check it speaks for its own coordinator; other callers need not. */
  session: Schema.optionalKey(SessionId),
});

export interface Send extends Schema.Schema.Type<typeof Send> {}

export const Reply = Schema.Struct({
  message: MessageId,
  from: CoordinatorId,
  body: Schema.NonEmptyString,
});

export interface Reply extends Schema.Schema.Type<typeof Reply> {}

export const Decline = Schema.Struct({
  message: MessageId,
  by: CoordinatorId,
  reason: Schema.NonEmptyString,
});

export interface Decline extends Schema.Schema.Type<typeof Decline> {}

export const MessageRef = Schema.Struct({ message: MessageId });

export interface MessageRef extends Schema.Schema.Type<typeof MessageRef> {}

export const MessagesOf = Schema.Struct({
  coordinator: CoordinatorId,
  unreadOnly: Schema.optionalKey(Schema.Boolean),
});

export interface MessagesOf extends Schema.Schema.Type<typeof MessagesOf> {}

export const AttachSession = Schema.Struct({
  coordinator: CoordinatorId,
  session: SessionId,
});

export interface AttachSession extends Schema.Schema.Type<
  typeof AttachSession
> {}

/**
 * Starts a fresh session for a coordinator. It starts from the coordinator's
 * saved state page; `handover` is extra text, put under it.
 */
export const FreshSession = Schema.Struct({
  coordinator: CoordinatorId,
  handover: Schema.optionalKey(Schema.NonEmptyString),
  reason: Schema.Literals(["work-done", "age", "switch", "by-hand", "request"]),
  /** Files the caller already uploaded, to go with the session's first message. */
  files: Schema.optionalKey(Schema.Array(RequestFileId)),
});

export interface FreshSession extends Schema.Schema.Type<typeof FreshSession> {}

/** Asks a coordinator to save its state and start fresh at its next idle moment. */
export const CheckpointRequest = Schema.Struct({
  coordinator: CoordinatorId,
  reason: CheckpointReason,
});

export interface CheckpointRequest extends Schema.Schema.Type<
  typeof CheckpointRequest
> {}

export const Retire = Schema.Struct({
  coordinator: CoordinatorId,
  successor: CoordinatorId,
});

export interface Retire extends Schema.Schema.Type<typeof Retire> {}

export class CoordinatorNotFound extends Schema.TaggedError<CoordinatorNotFound>()(
  "CoordinatorNotFound",
  { coordinator: CoordinatorId },
) {}

export class CoordinatorExists extends Schema.TaggedError<CoordinatorExists>()(
  "CoordinatorExists",
  { coordinator: CoordinatorId },
) {}

export class CoordinatorRetired extends Schema.TaggedError<CoordinatorRetired>()(
  "CoordinatorRetired",
  { coordinator: CoordinatorId, successor: Schema.optionalKey(CoordinatorId) },
) {}

export class MessageNotFound extends Schema.TaggedError<MessageNotFound>()(
  "MessageNotFound",
  { message: MessageId },
) {}

/** A handover can be declined once; the second decline goes to General. */
export class AlreadyDeclined extends Schema.TaggedError<AlreadyDeclined>()(
  "AlreadyDeclined",
  { message: MessageId },
) {}

/**
 * Two remits claiming one thing: the same repository, an identical owner
 * glob or path, or the same machine. Overlapping globs are fine; `route`
 * ranks them.
 */
export class RemitClash extends Schema.TaggedError<RemitClash>()("RemitClash", {
  coordinator: CoordinatorId,
  other: CoordinatorId,
  entry: Schema.NonEmptyString,
}) {}

/** A coordinator's machines naming one Upkeep doesn't know, or one twice. */
export class BadMachineList extends Schema.TaggedError<BadMachineList>()(
  "BadMachineList",
  {
    coordinator: CoordinatorId,
    machine: MachineId,
    reason: Schema.Literals(["unknown", "repeated"]),
  },
) {}

/** General can't be retired, nor a coordinator into itself, a retired one or one already retired. */
export class CannotRetire extends Schema.TaggedError<CannotRetire>()(
  "CannotRetire",
  {
    coordinator: CoordinatorId,
    reason: Schema.Literals([
      "general",
      "own-successor",
      "already-retired",
      "successor-retired",
    ]),
  },
) {}

/** Puts an area coordinator to sleep: its session is archived until something is sent to it. */
export const SleepRequest = Schema.Struct({
  coordinator: CoordinatorId,
  reason: Schema.optionalKey(Schema.NonEmptyString),
});

export interface SleepRequest extends Schema.Schema.Type<typeof SleepRequest> {}

/** General and the coordinator that answers requests never sleep, nor one with something still going on. */
export class CannotSleep extends Schema.TaggedError<CannotSleep>()(
  "CannotSleep",
  {
    coordinator: CoordinatorId,
    reason: Schema.Literals([
      "general",
      "home",
      "not-running",
      "not-idle",
      "live-workers",
      "queued-starts",
      "open-permissions",
      "pending-wakes",
    ]),
  },
) {}

/** A coordinator record or one of its messages, as it changes. */
export const CoordinatorChange = Schema.TaggedUnion({
  Coordinator: { coordinator: Coordinator },
  Message: { message: Message },
});

export type CoordinatorChange = typeof CoordinatorChange.Type;

/** A reply, accept or decline on a message that isn't open. */
export class MessageClosed extends Schema.TaggedError<MessageClosed>()(
  "MessageClosed",
  { message: MessageId, state: MessageState },
) {}
