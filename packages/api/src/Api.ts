/**
 * The server's HTTP API, shared by the server, its workers and the CLI so each
 * side encodes and decodes the same shapes. Admins read jobs and runs, start
 * runs and manage tracked repositories and tokens; workers take runs and
 * report on them.
 */
import { Context, Effect, Schema, Struct } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
  OpenApi,
} from "effect/http-api";
import {
  PutReportEntry,
  ReportCreate,
  ReportDefinition,
  ReportDetail,
  ReportEntrySummary,
  ReportId,
  ReportOverview,
  ReportUpdate,
  WorkerReportContext,
} from "./Reports";
import {
  Activity,
  AgentModel,
  AgentSetup,
  AssistDraft,
  AssistUrl,
  Attention,
  AttentionComment,
  AttentionDetail,
  AttentionDetailState,
  AttentionFound,
  AttentionRelation,
  CatchUp,
  CatchUpPlacement,
  CatchUpRules,
  ChatSettings,
  Change,
  CheckIn,
  CheckIns,
  Command,
  DesktopTheme,
  GitHubToken,
  Heal,
  HealDecision,
  JobId,
  JobStatus,
  LogEntry,
  LogLine,
  Note,
  NoteScope,
  NotificationSettings,
  OmarchyTheme,
  Outcome,
  Parked,
  Period,
  PermissionPrompts,
  PromptDecision,
  Precedent,
  Impact,
  Proposal,
  ProposalMode,
  ProposalState,
  Release,
  ReleaseEntry,
  ReleaseScan,
  ReleasesPage,
  RepoName,
  Run,
  RunState,
  RunSchedules,
  RunSession,
  SessionSchedules,
  Shepherd,
  ShepherdDecision,
  ShepherdEvent,
  ShepherdFix,
  ShepherdHours,
  ShepherdOutcome,
  ShepherdPr,
  ShepherdRepo,
  ShepherdSetting,
  ShepherdSettled,
  ShepherdStackPlace,
  ShepherdTalk,
  SkillChange,
  SkillChangeState,
  SkillsPage,
  SkillsSnapshot,
  SourceCheck,
  SourceState,
  StateChange,
  Status,
  Task,
  TaskLink,
  TaskState,
  Timeline,
  TimelineItem,
  TimelineWho,
  TrackedRepo,
  WikiEntry,
  WikiHit,
  WikiPage,
  WorkerAgents,
  WorkerMachine,
  WorkerSession,
} from "./Domain";

/** The admin a request was authenticated as. */
export class CurrentAdmin extends Context.Service<
  CurrentAdmin,
  { readonly name: string }
>()("@upkeep/api/Api/CurrentAdmin") {}

/** The worker a request was authenticated as. */
export class CurrentWorker extends Context.Service<
  CurrentWorker,
  { readonly name: string }
>()("@upkeep/api/Api/CurrentWorker") {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class JobNotFound extends Schema.TaggedError<JobNotFound>()(
  "JobNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no job ${this.id}`;
  }
}

/** A job that only runs for a release was queued without one. */
export class ReleaseRequired extends Schema.TaggedError<ReleaseRequired>()(
  "ReleaseRequired",
  { id: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message() {
    return `${this.id} runs for a release; give one with --release`;
  }
}

/**
 * A run was narrowed to a repository the job can't be narrowed to: a job that
 * doesn't work on repositories, or one the repository isn't tracked for.
 */
export class RepoNotScopable extends Schema.TaggedError<RepoNotScopable>()(
  "RepoNotScopable",
  { id: Schema.String, repo: Schema.String, reason: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message() {
    return `${this.id} can't run for ${this.repo}: ${this.reason}`;
  }
}

/**
 * The version of what a worker has to read from the server. Bump it whenever
 * a run gains a value an older worker can't decode, such as a new trigger, so
 * the server refuses older workers before handing them a run rather than
 * leaving it stranded until the lost-run sweep. Release in the same rollout
 * as a bump: workers installed from releases can only catch up through one.
 */
export const protocol = 14;

/** A worker claimed work with an older protocol than the server's. */
export class WorkerOutdated extends Schema.TaggedError<WorkerOutdated>()(
  "WorkerOutdated",
  { worker: Schema.Int, server: Schema.Int },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `This worker is older than the server (protocol ${this.worker}, the server's is ${this.server}), so it's given no runs until upkeep is updated here`;
  }
}

/**
 * The server can't hand a worker its own binary: it runs from source, or on
 * another system or architecture than the worker asked for.
 */
export class BinaryUnavailable extends Schema.TaggedError<BinaryUnavailable>()(
  "BinaryUnavailable",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

/** The server's own binary, with the version it is. */
const binaryStream = HttpApiSchema.WithHeaders(
  HttpApiSchema.StreamUint8Array({ contentType: "application/octet-stream" }),
  { "x-upkeep-version": Schema.String },
);

export class RunNotFound extends Schema.TaggedError<RunNotFound>()(
  "RunNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no run ${this.id}`;
  }
}

export class NoteNotFound extends Schema.TaggedError<NoteNotFound>()(
  "NoteNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no note ${this.id}`;
  }
}

export class TaskNotFound extends Schema.TaggedError<TaskNotFound>()(
  "TaskNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no task ${this.id}`;
  }
}

export class ReportNotFound extends Schema.TaggedError<ReportNotFound>()(
  "ReportNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no report ${this.id}`;
  }
}

export class ReportExists extends Schema.TaggedError<ReportExists>()(
  "ReportExists",
  { id: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `Report ${this.id} already exists`;
  }
}

export class ReportInvalid extends Schema.TaggedError<ReportInvalid>()(
  "ReportInvalid",
  { problems: Schema.Array(Schema.String) },
  { httpApiStatus: 400 },
) {
  override get message() {
    return this.problems.join("; ");
  }
}

/** A session or pane that can't be taken on as a worker, and why. */
export class TakeRefused extends Schema.TaggedError<TakeRefused>()(
  "TakeRefused",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

/**
 * The chat can't reach the general agent: OpenCode's service isn't running on
 * the server's machine, or didn't answer.
 */
export class ChatUnavailable extends Schema.TaggedError<ChatUnavailable>()(
  "ChatUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

/**
 * Another machine's Upkeep worker couldn't be asked about its headless
 * workers: it isn't connected to the server, it's too old to answer, or it
 * answered with why it couldn't. `offline` is true when it isn't connected,
 * so a caller can say the machine is unreachable rather than the worker gone.
 */
export class MachineUnavailable extends Schema.TaggedError<MachineUnavailable>()(
  "MachineUnavailable",
  { message: Schema.String, offline: Schema.Boolean },
  { httpApiStatus: 503 },
) {}

/**
 * One call to a machine's workers, `op` one of the worker's own (start, get,
 * read, send, stop, inspect, observe, and checkout and removeWorktree for a
 * pane worker's worktree there), with its input and answer
 * as JSON text: the server only carries them down the machine's channel, and
 * the worker on each end reads them with its own schemas.
 */
export const MachineCall = Schema.Struct({ body: Schema.String });

export interface MachineCall extends Schema.Schema.Type<typeof MachineCall> {}

/**
 * Something happened to a session on a machine that may change a headless
 * worker's state: a turn started or ended, a question was asked or answered,
 * or it was archived. `Connected` comes first, once the machine's events are
 * flowing.
 */
export const MachineEvent = Schema.Struct({
  type: Schema.String,
  session: Schema.NullOr(Schema.String),
});

export interface MachineEvent extends Schema.Schema.Type<typeof MachineEvent> {}

/** What can be asked of a machine's headless workers. */
export const MachineOp = Schema.Literals([
  "start",
  "get",
  "read",
  "send",
  "stop",
  "inspect",
  "observe",
  "checkout",
  "removeWorktree",
  "answerPrompt",
]);

export type MachineOp = typeof MachineOp.Type;

/**
 * Your answer to a permission prompt, as the dashboard and the phone
 * notification send it: the worker on the machine the prompt waits on carries
 * it out, in the session and request it names.
 */
export const PromptAnswer = Schema.Struct({
  worker: Schema.String,
  session: Schema.String,
  id: Schema.String,
  decision: PromptDecision,
  /** What a denial tells the agent. */
  message: Schema.optionalKey(Schema.String),
});

export interface PromptAnswer extends Schema.Schema.Type<typeof PromptAnswer> {}

const machineCallParams = { machine: Schema.String, op: MachineOp };

/**
 * Open issues couldn't be read from GitHub: no GitHub token is configured on
 * the server, or GitHub's GraphQL API didn't answer.
 */
export class IssuesUnavailable extends Schema.TaggedError<IssuesUnavailable>()(
  "IssuesUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

export class InboxPairingNotFound extends Schema.TaggedError<InboxPairingNotFound>()(
  "InboxPairingNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no connected Inbox ${this.id}`;
  }
}

/** A pasted link that isn't a Plannotator Inbox link code, or has run out. */
export class InboxLinkInvalid extends Schema.TaggedError<InboxLinkInvalid>()(
  "InboxLinkInvalid",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/**
 * An Inbox can't be reached: `plannotator` isn't on the server's PATH, its
 * Inbox isn't running, or a connected Inbox's door didn't answer.
 */
export class InboxUnavailable extends Schema.TaggedError<InboxUnavailable>()(
  "InboxUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

/**
 * An Inbox answered and turned the request down, with its own code and
 * words, such as `validation_error` or `device_revoked`.
 */
export class InboxRefused extends Schema.TaggedError<InboxRefused>()(
  "InboxRefused",
  { code: Schema.String, message: Schema.String },
  { httpApiStatus: 422 },
) {}

export class EntryNotFound extends Schema.TaggedError<EntryNotFound>()(
  "EntryNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no inbox entry ${this.id}`;
  }
}

export class SkillChangeNotFound extends Schema.TaggedError<SkillChangeNotFound>()(
  "SkillChangeNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no skill change ${this.id}`;
  }
}

export class AssistDraftNotFound extends Schema.TaggedError<AssistDraftNotFound>()(
  "AssistDraftNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no assist draft ${this.id}`;
  }
}

/** The bot couldn't post an approved draft, which is left failed with why. */
export class AssistPostError extends Schema.TaggedError<AssistPostError>()(
  "AssistPostError",
  { id: Schema.String, reason: Schema.String },
  { httpApiStatus: 502 },
) {
  override get message() {
    return `Draft ${this.id} wasn't posted: ${this.reason}`;
  }
}

export class ShepherdPrNotFound extends Schema.TaggedError<ShepherdPrNotFound>()(
  "ShepherdPrNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `Shepherd isn't looking after ${this.id}`;
  }
}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `Session ${this.id} wasn't shared with the server`;
  }
}

/** A repository with no release comparison: not tracked for it, or not read yet. */
export class ReleaseNotFound extends Schema.TaggedError<ReleaseNotFound>()(
  "ReleaseNotFound",
  { repo: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no release comparison of ${this.repo}`;
  }
}

/**
 * An action on a release comparison the page no longer shows: it was read
 * again, or your choices changed it, or it can't be acted on as it stands.
 */
export class ReleaseStale extends Schema.TaggedError<ReleaseStale>()(
  "ReleaseStale",
  { repo: Schema.String, reason: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `${this.repo}: ${this.reason}`;
  }
}

/**
 * An agent's OpenCode session as `opencode session export` wrote it, and the
 * repository it worked in, so another worker can import and open it.
 */
export const SessionExport = Schema.Struct({
  repo: RepoName,
  export: Schema.String,
});

export interface SessionExport extends Schema.Schema.Type<
  typeof SessionExport
> {}

/**
 * Hand Shepherd a pull request, or a pushed branch with none yet, which joins
 * once one opens for it. Adding one it already has updates it: a push sends
 * the session it came from again, so the export is always the latest. A pull
 * request may come without its branch, which its first read fills in.
 */
export const ShepherdAdd = Schema.Struct({
  repo: RepoName,
  /** The pull request, or null for a branch with none yet. */
  number: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  ),
  branch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Someone else's pull request you pushed to: it starts at Strict and asks you. */
  theirs: Schema.optionalKey(Schema.Boolean),
  /** The OpenCode session it was pushed from. */
  session: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** That session as `opencode session export` wrote it. */
  export: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The Plannotator Inbox thread it was pushed from. */
  thread: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The machine it was pushed from. */
  machine: Schema.optionalKey(Schema.NullOr(Schema.String)),
}).check(
  Schema.makeFilter(
    (added) =>
      (added.number ?? null) !== null ||
      added.branch !== undefined ||
      "A branch with no pull request needs its name",
  ),
);

export interface ShepherdAdd extends Schema.Schema.Type<typeof ShepherdAdd> {}

/** Your answer to someone else's pull request joining: a setting, or remove it. */
export const ShepherdAnswer = Schema.Struct({
  answer: Schema.Union([ShepherdSetting, Schema.Literal("remove")]),
});

export interface ShepherdAnswer extends Schema.Schema.Type<
  typeof ShepherdAnswer
> {}

/** The session holding or letting go of pull requests while it works on them. */
export const ShepherdHolder = Schema.Struct({
  session: Schema.String.check(Schema.isMinLength(1)),
});

export interface ShepherdHolder extends Schema.Schema.Type<
  typeof ShepherdHolder
> {}

/**
 * What a hold took: every layer of the stack, now stopped for the session,
 * the runs of fixes still under way on them, which finish and push what they
 * would have, and when it took them.
 */
export const ShepherdHeld = Schema.Struct({
  layers: Schema.Array(ShepherdPr),
  running: Schema.Array(Schema.String),
  at: Schema.Finite,
});

export interface ShepherdHeld extends Schema.Schema.Type<typeof ShepherdHeld> {}

/** A Shepherd pull request, by its ID. */
const shepherdPr = { id: Schema.String };

/** Something a pass noticed, as the worker sends it; the server adds its ID and PR. */
export const ShepherdEventInput = ShepherdEvent.mapFields(
  Struct.omit(["id", "pr", "run"]),
);

export interface ShepherdEventInput extends Schema.Schema.Type<
  typeof ShepherdEventInput
> {}

/** What a pass saw of one of Shepherd's pull requests. */
export const ShepherdSeen = Schema.Struct({
  id: Schema.String,
  /** The pull request a branch that was waiting for one has now. */
  number: Schema.optionalKey(Schema.Int),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Merged or closed ones are forgotten, with what's kept of them. */
  state: Schema.Literals(["waiting", "open", "merged", "closed"]),
  /**
   * It's work, and outside working time, so it wasn't read and nothing is
   * fixed until working time comes back.
   */
  offHours: Schema.optionalKey(Schema.Boolean),
  head: Schema.NullOr(Schema.String),
  /** Its own branch, for one added by its number alone. */
  branch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** The branch it merges into. */
  base: Schema.optionalKey(Schema.String),
  /** Its place in its GitHub stack, or null when it's in none. */
  stack: Schema.optionalKey(Schema.NullOr(ShepherdStackPlace)),
  /** What a full read covered, as `<sha>:<checks state>`, when it was read in full. */
  readMark: Schema.optionalKey(Schema.String),
  /** What it noticed; one seen before, by its key, is skipped. */
  events: Schema.Array(ShepherdEventInput),
});

export interface ShepherdSeen extends Schema.Schema.Type<typeof ShepherdSeen> {}

/** What the server made of a pass. */
export const ShepherdReported = Schema.Struct({
  /** Events it hadn't seen. */
  added: Schema.Int,
  joined: Schema.Int,
  /** Pull requests forgotten as merged or closed. */
  ended: Schema.Int,
});

export interface ShepherdReported extends Schema.Schema.Type<
  typeof ShepherdReported
> {}

/**
 * One pull request a fix took: the trusted events it takes up on it, and a
 * held fix you sent back for it to start from.
 */
export const ShepherdLayer = Schema.Struct({
  pr: ShepherdPr,
  events: Schema.Array(ShepherdEvent),
  carry: Schema.NullOr(Schema.String),
});

export interface ShepherdLayer extends Schema.Schema.Type<
  typeof ShepherdLayer
> {}

/**
 * A fix a run took: the pull request, the trusted events it takes up, and
 * the latest export of the session it was pushed from, when there is one.
 * A pull request in a stack brings the stack's other Shepherd pull requests
 * into the same fix, in `stack`.
 */
export const ShepherdClaim = Schema.Struct({
  pr: ShepherdPr,
  events: Schema.Array(ShepherdEvent),
  session: Schema.NullOr(SessionExport),
  /** A held fix you sent back, for this fix to start from. */
  carry: Schema.NullOr(Schema.String),
  /**
   * Every Shepherd pull request in its stack, bottom first, this one too;
   * only this one when it isn't stacked. A stopped one comes with no events,
   * as it's only there to be kept in step.
   */
  stack: Schema.Array(ShepherdLayer),
});

export interface ShepherdClaim extends Schema.Schema.Type<
  typeof ShepherdClaim
> {}

/** How a fix ended, as its run reports it. */
export const ShepherdFixResult = Schema.Struct({
  /** It couldn't be done; its events wait for the next fix, and the third such stops the pull request. */
  failed: Schema.Boolean,
  row: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(ShepherdOutcome),
  summary: Schema.NullOr(Schema.String),
  /** The commit it started from, so its own changes are `from..commit`. */
  from: Schema.optionalKey(Schema.NullOr(Schema.String)),
  commit: Schema.NullOr(Schema.String),
  pushed: Schema.Boolean,
  evidence: Schema.NullOr(Schema.String),
  /** The model and variant its agent ran on, as `provider/model#variant`; none when code alone fixed it. */
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Stop the pull request, and why, such as Copilot contradicting itself. */
  stop: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The copy of the session it worked in, for the next fix to reuse. */
  fork: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What it says on GitHub once it lands, and whether it already has. */
  talk: Schema.optionalKey(Schema.Array(ShepherdTalk)),
  talked: Schema.optionalKey(Schema.Boolean),
  /**
   * For a stack, where each of its pull requests ended, by ID: what it
   * started from, its last commit and whether that's pushed, and a stop of
   * its own. The fields above are the claimed pull request's and the
   * stack's as a whole.
   */
  layers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        pr: Schema.String,
        from: Schema.NullOr(Schema.String),
        commit: Schema.NullOr(Schema.String),
        pushed: Schema.Boolean,
        stop: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
}).check(
  Schema.makeFilter(({ pushed, commit }) =>
    pushed && commit === null ? "a pushed fix needs its commit" : undefined,
  ),
);

export interface ShepherdFixResult extends Schema.Schema.Type<
  typeof ShepherdFixResult
> {}

/**
 * A pull request Shepherd let go of as it merged or closed, still to be told
 * in the Inbox: in Shepherd's own thread on the worker that fixed it, and
 * the thread it was pushed from, on the machine it was pushed from.
 */
export const ShepherdEnded = Schema.Struct({
  id: Schema.String,
  repo: Schema.String,
  number: Schema.Int,
  title: Schema.NullOr(Schema.String),
  merged: Schema.Boolean,
  thread: Schema.NullOr(Schema.String),
  machine: Schema.NullOr(Schema.String),
  reportThread: Schema.NullOr(Schema.String),
  forkWorker: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface ShepherdEnded extends Schema.Schema.Type<
  typeof ShepherdEnded
> {}

/**
 * A pull request Shepherd stopped on its own, by a fix's Stop line or after
 * failed fixes, to ask you in the Inbox whether to resume it: `asked` is
 * where it was asked, `<message>/<question>`, or null until it is.
 */
export const ShepherdStop = Schema.Struct({
  pr: ShepherdPr,
  /** When it stopped, which tells one stop from the next. */
  at: Schema.Finite,
  asked: Schema.NullOr(Schema.String),
});

export interface ShepherdStop extends Schema.Schema.Type<typeof ShepherdStop> {}

/** Your answer to a stop: resume it, with a note for the next fix, or leave it. */
export const ShepherdStopAnswer = Schema.Struct({
  resume: Schema.Boolean,
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface ShepherdStopAnswer extends Schema.Schema.Type<
  typeof ShepherdStopAnswer
> {}

/** Your answer to a held fix, with a note for the next fix when it's sent back. */
export const ShepherdFixAnswer = Schema.Struct({
  answer: ShepherdDecision,
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface ShepherdFixAnswer extends Schema.Schema.Type<
  typeof ShepherdFixAnswer
> {}

/** A fix its worker has yet to report in the Inbox, or a held one waiting on your answer. */
export const ShepherdReport = Schema.Struct({
  fix: ShepherdFix,
  pr: ShepherdPr,
  /** What came in that the fix took up, which its talk is about. */
  events: Schema.Array(ShepherdEvent),
  /**
   * Each pull request the fix took, bottom first, the one above too: one
   * for a pull request on its own, every Shepherd one in a stack's fix.
   */
  layers: Schema.Array(
    Schema.Struct({
      fix: ShepherdFix,
      pr: ShepherdPr,
      events: Schema.Array(ShepherdEvent),
    }),
  ),
});

export interface ShepherdReport extends Schema.Schema.Type<
  typeof ShepherdReport
> {}

/** What came of a held fix once its worker acted on your answer. */
export const ShepherdSettle = Schema.Struct({
  settled: ShepherdSettled,
  /** The commit pushed, which may be a merge onto the branch's newer tip. */
  commit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Whether what it says on GitHub has been said. */
  talked: Schema.optionalKey(Schema.Boolean),
  /** For a stack, the commit pushed to each of its pull requests, by ID. */
  layers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        pr: Schema.String,
        commit: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});

export interface ShepherdSettle extends Schema.Schema.Type<
  typeof ShepherdSettle
> {}

export class ShepherdFixNotFound extends Schema.TaggedError<ShepherdFixNotFound>()(
  "ShepherdFixNotFound",
  { run: Schema.String },
) {
  override get message() {
    return `No fix of Shepherd's is held for an answer as ${this.run}`;
  }
}

/** A held skill change as its worker sends it; the server adds its ID, the worker and the time. */
export const SkillChangeInput = SkillChange.mapFields(
  Struct.omit(["id", "worker", "at"]),
);

export interface SkillChangeInput extends Schema.Schema.Type<
  typeof SkillChangeInput
> {}

/** Move a held skill change on, such as once it's landed. */
/** What a session, an agent in a run or you send for the wiki. */
export const WikiEntryInput = Schema.Struct({
  about: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  text: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(8000)),
  ),
  links: Schema.optionalKey(Schema.Array(Schema.String)),
  repos: Schema.optionalKey(Schema.Array(RepoName)),
  /** A head start for the filing agent: where to look or what to gather around it. */
  instructions: Schema.optionalKey(
    Schema.String.pipe(Schema.check(Schema.isMaxLength(4000))),
  ),
  session: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface WikiEntryInput extends Schema.Schema.Type<
  typeof WikiEntryInput
> {}

/**
 * The most entries one call sends for the wiki. Entries sent together are a
 * group, which one `wiki` run files together.
 */
export const maxWikiEntries = 50;

/** Search by meaning was asked for, and the server has no QMD to ask, or it failed. */
export class MeaningUnavailable extends Schema.TaggedError<MeaningUnavailable>()(
  "MeaningUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

/** A proposal as a source review sends it. */
export const ProposalInput = Schema.Struct({
  title: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  why: Schema.String,
  how: Schema.String,
  tradeOffs: Schema.optionalKey(Schema.NullOr(Schema.String)),
  source: Schema.optionalKey(Schema.NullOr(Schema.String)),
  patch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  base: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface ProposalInput extends Schema.Schema.Type<
  typeof ProposalInput
> {}

/** How a worker moves a proposal on. */
export const ProposalUpdate = Schema.Struct({
  state: Schema.optionalKey(ProposalState),
  title: Schema.optionalKey(Schema.String),
  why: Schema.optionalKey(Schema.String),
  how: Schema.optionalKey(Schema.String),
  tradeOffs: Schema.optionalKey(Schema.NullOr(Schema.String)),
  commit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  session: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface ProposalUpdate extends Schema.Schema.Type<
  typeof ProposalUpdate
> {}

export class ProposalNotFound extends Schema.TaggedError<ProposalNotFound>()(
  "ProposalNotFound",
  { id: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `No proposal ${this.id}`;
  }
}

/**
 * Your answer to a waiting proposal: `approve` starts it in Upkeep, `local`
 * keeps it for you to start yourself.
 */
export const ProposalAnswer = Schema.Struct({
  answer: Schema.Literals(["approve", "local", "revise", "drop", "later"]),
  /** Why, or for `revise` what to change. */
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** For `later`: how many days until it comes back, 90 by default. */
  days: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

export interface ProposalAnswer extends Schema.Schema.Type<
  typeof ProposalAnswer
> {}

export const SkillChangeStateUpdate = Schema.Struct({
  state: SkillChangeState,
  commit: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface SkillChangeStateUpdate extends Schema.Schema.Type<
  typeof SkillChangeStateUpdate
> {}

/** A picture or video a draft carries, as base64. */
export const AssistMediaInput = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[\w.-]+$/)),
  type: Schema.String,
  data: Schema.String,
});

export interface AssistMediaInput extends Schema.Schema.Type<
  typeof AssistMediaInput
> {}

/** A draft as its worker sends it; the server adds the worker, state and time. */
export const AssistDraftInput = Schema.Struct({
  url: AssistUrl,
  ask: Schema.String,
  body: Schema.String,
  model: Schema.String,
  checked: Schema.String,
  head: Schema.optionalKey(Schema.NullOr(Schema.String)),
  run: Schema.String,
  media: Schema.Array(AssistMediaInput),
});

export interface AssistDraftInput extends Schema.Schema.Type<
  typeof AssistDraftInput
> {}

/**
 * Your answer to a draft in the Inbox: post it as the bot, draft it again
 * with your note, or drop it. `anyway` posts it even though the issue or
 * pull request changed since it was drafted, once you've been asked.
 */
export const AssistAnswer = Schema.Union([
  Schema.Struct({
    answer: Schema.Literal("approve"),
    anyway: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ answer: Schema.Literal("revise"), note: Schema.String }),
  Schema.Struct({ answer: Schema.Literal("drop") }),
  /** Remove a comment the bot posted straight away, as your own work's. */
  Schema.Struct({ answer: Schema.Literal("delete") }),
]);

export type AssistAnswer = typeof AssistAnswer.Type;

/**
 * A failure triage has seen on your machines that may be the one an issue
 * reports, with the machines' names already replaced by "machine 1" and on,
 * the same name for the same machine throughout one answer.
 */
export const AssistTriageMatch = Schema.Struct({
  title: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  count: Schema.Int,
  firstSeen: Schema.Finite,
  lastSeen: Schema.Finite,
  /** How many of your machines it happened on. */
  machines: Schema.Int,
  /** Its latest messages, newest first. */
  messages: Schema.Array(Schema.String),
});

export interface AssistTriageMatch extends Schema.Schema.Type<
  typeof AssistTriageMatch
> {}

/**
 * What came of an answer: the draft as it is now, and a redraft's run. An
 * approved draft whose issue or pull request changed since it was drafted
 * isn't posted: it stays waiting, with what changed, to ask you again.
 */
export const AssistAnswered = Schema.Struct({
  draft: AssistDraft,
  run: Schema.NullOr(Schema.String),
  changed: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface AssistAnswered extends Schema.Schema.Type<
  typeof AssistAnswered
> {}

/** A worker reported on a run it isn't running, such as one that was lost. */
export class RunNotClaimed extends Schema.TaggedError<RunNotClaimed>()(
  "RunNotClaimed",
  { id: Schema.String, worker: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `Run ${this.id} isn't running on ${this.worker}`;
  }
}

/** A run that's already ended, so there's nothing to cancel. */
export class RunFinished extends Schema.TaggedError<RunFinished>()(
  "RunFinished",
  { id: Schema.String, state: RunState },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `Run ${this.id} has already ${this.state}`;
  }
}

/** A run that hasn't ended yet, so it can't be run again. */
export class RunGoing extends Schema.TaggedError<RunGoing>()(
  "RunGoing",
  { id: Schema.String, state: RunState },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `Run ${this.id} is still ${this.state}`;
  }
}

/** A repository the server doesn't track. */
export class RepoNotTracked extends Schema.TaggedError<RepoNotTracked>()(
  "RepoNotTracked",
  { repo: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `${this.repo} isn't tracked`;
  }
}

/** Jobs a repository can't be opted into: unknown, or not working on repositories. */
export class UntrackedJobs extends Schema.TaggedError<UntrackedJobs>()(
  "UntrackedJobs",
  { jobs: Schema.Array(Schema.String) },
  { httpApiStatus: 400 },
) {
  override get message() {
    return `A repository can't be opted into ${this.jobs.join(", ")}: only jobs that work on repositories`;
  }
}

/** A cancelled run, and whether it was dropped from the queue before it ran. */
export const Cancelled = Schema.Struct({
  run: Run,
  dropped: Schema.Boolean,
});

export interface Cancelled extends Schema.Schema.Type<typeof Cancelled> {}

/** Changes to a heal's record; each given field replaces what's there. */
export const HealUpdate = Schema.Struct({
  decision: Schema.optionalKey(HealDecision),
  reason: Schema.optionalKey(Schema.String),
  decidedBy: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  variant: Schema.optionalKey(Schema.String),
  /** Added to the heal's actions. */
  action: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
  directory: Schema.optionalKey(Schema.String),
});

export interface HealUpdate extends Schema.Schema.Type<typeof HealUpdate> {}

/**
 * What the decision model made of an update the regression rules couldn't
 * settle, kept for a day's count of its decisions.
 */
export const RegressionDecision = Schema.Struct({
  /** The released repository or the package that moved. */
  package: Schema.String,
  from: Schema.String,
  to: Schema.String,
  /** The model that decided, as `provider/model`. */
  model: Schema.String,
  /** How likely it thought the update is to change an app, from 0 to 1. */
  probability: Schema.Number.check(
    Schema.isBetween({ minimum: 0, maximum: 1 }),
  ),
  verdict: Schema.Literals(["check", "skip"]),
});

export interface RegressionDecision extends Schema.Schema.Type<
  typeof RegressionDecision
> {}

/**
 * What a run reports as it goes: `summary` replaces its summary, `change` is
 * added to its changes, `attention` marks it as needing a person, and
 * `period` and `agent` set the stretch of the inbox a summary run covers and
 * the model that writes it, and `session` is the session its agent works in.
 */
export const RunReport = Schema.Struct({
  summary: Schema.optionalKey(Schema.String),
  change: Schema.optionalKey(Change),
  attention: Schema.optionalKey(Schema.Boolean),
  period: Schema.optionalKey(Period),
  agent: Schema.optionalKey(AgentModel),
  session: Schema.optionalKey(RunSession),
});

export interface RunReport extends Schema.Schema.Type<typeof RunReport> {}

/** What a token can do: an admin runs the server, a worker runs jobs. */
export const TokenScope = Schema.Literals(["admin", "worker"]);

export type TokenScope = typeof TokenScope.Type;

/** A token's name, which the server knows its holder by. */
export const TokenName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
);

/** A token's holder. The token itself is only shown when it's issued. */
export const Token = Schema.Struct({
  name: Schema.String,
  createdAt: Schema.Finite,
});

export interface Token extends Schema.Schema.Type<typeof Token> {}

export class TokenExists extends Schema.TaggedError<TokenExists>()(
  "TokenExists",
  { scope: TokenScope, holder: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `There's already a ${this.scope} called ${this.holder}`;
  }
}

export class TokenNotFound extends Schema.TaggedError<TokenNotFound>()(
  "TokenNotFound",
  { scope: TokenScope, holder: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `There's no ${this.scope} called ${this.holder}`;
  }
}

/** A backup of the server's store, kept in the backups folder beside it. */
export const BackupFile = Schema.Struct({
  /** Such as `upkeep-2026-11-20T20-15-00.upkeep-backup`. */
  name: Schema.String,
  bytes: Schema.Finite,
  /** When it was made, in milliseconds. */
  at: Schema.Finite,
});

export interface BackupFile extends Schema.Schema.Type<typeof BackupFile> {}

/** A backup that can't be made or restored, such as one that isn't a store. */
export class BackupError extends Schema.TaggedError<BackupError>()(
  "BackupError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** No backup has that name, or a download link that's used or past its time. */
export class UnknownBackup extends Schema.TaggedError<UnknownBackup>()(
  "UnknownBackup",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class AdminAuthorization extends HttpApiMiddleware.Service<
  AdminAuthorization,
  { provides: CurrentAdmin; requires: never }
>()("@upkeep/api/Api/AdminAuthorization", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized,
}) {}

export class WorkerAuthorization extends HttpApiMiddleware.Service<
  WorkerAuthorization,
  { provides: CurrentWorker; requires: never }
>()("@upkeep/api/Api/WorkerAuthorization", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized,
}) {}

/** The most runs one list returns. */
export const maxRuns = 200;

/** The most log lines one request carries, either way. */
export const maxLogLines = 1000;

/** How many of a failed run's last log lines a heal reads. */
export const healLogLines = 200;

/** How many earlier heals of the same job and target a heal reads. */
export const earlierHeals = 5;

/** The most releases one report carries. */
export const maxReleases = 1000;

/** The most commits one request to the inbox carries, either way. */
export const maxCommits = 500;

/**
 * The most Activity items one report carries: a run reads up to 100 events
 * from each tracked repository, so it sends them in batches of this many.
 */
export const maxTimelineItems = 1000;

/** The most Activity groups one page returns. */
export const maxTimelineGroups = 100;

/** How many days the Activity page keeps. */
export const timelineDays = 90;

/** How many days of read entries the inbox shows by default. */
export const inboxDays = 7;

/** The most attention items one collection carries. */
export const maxAttention = 2000;

/** How old the attention job's last run is before a refresh runs it again. */
export const attentionRefreshMs = 5 * 60_000;

/**
 * What hiding an attention item does: show it again, hide it until anything
 * about it changes, or hide it for good.
 */
export const AttentionHide = Schema.Literals([
  "shown",
  "until-changed",
  "forever",
]);

export type AttentionHide = typeof AttentionHide.Type;

/**
 * How long a scheduled catch-up run waits for its first worker before the
 * fallback takes it.
 */
export const catchUpFallbackMs = 15 * 60_000;

/** How far back the Catch up page reaches before a context's first mark. */
export const catchUpFirstDays = 7;

/** The most placements one catch-up run sends. */
export const maxPlacements = 2000;

/** What the catch-up job sends of its placements. */
export const CatchUpPlacements = Schema.Struct({
  placements: Schema.Array(CatchUpPlacement).pipe(
    Schema.check(Schema.isMaxLength(maxPlacements)),
  ),
});

export interface CatchUpPlacements extends Schema.Schema.Type<
  typeof CatchUpPlacements
> {}

/** The repositories that use a repository, as a bump found them. */
export const RepoConsumers = Schema.Struct({
  repo: RepoName,
  consumers: Schema.Array(RepoName),
});

export interface RepoConsumers extends Schema.Schema.Type<
  typeof RepoConsumers
> {}

/** Which contexts Caught up marks, and when the page it was pressed on was put together. */
export const CaughtUp = Schema.Struct({
  contexts: Schema.Literals(["work", "personal", "both"]),
  at: Schema.Finite,
});

export interface CaughtUp extends Schema.Schema.Type<typeof CaughtUp> {}

/**
 * What the attention job found: every item in scope. With `complete`, any
 * item it no longer found is gone, closed or no longer involving you; a run
 * that couldn't read everything leaves the rest as they were.
 */
export const AttentionSnapshot = Schema.Struct({
  items: Schema.Array(AttentionFound).pipe(
    Schema.check(Schema.isMaxLength(maxAttention)),
  ),
  /**
   * How the items tie together on GitHub, which the server finds stacks of
   * pull requests in. A worker without it leaves them as they were.
   */
  relations: Schema.optionalKey(
    Schema.Array(AttentionRelation).pipe(
      Schema.check(Schema.isMaxLength(maxAttention * 20)),
    ),
  ),
  complete: Schema.Boolean,
  /** Whether it's work time, from the worker's check, or null without one. */
  workTime: Schema.NullOr(Schema.Boolean),
  staleDays: Schema.Int.check(Schema.isGreaterThan(0)),
});

export interface AttentionSnapshot extends Schema.Schema.Type<
  typeof AttentionSnapshot
> {}

/** The most of each kind of answer one context run carries. */
export const maxContext = 200;

/**
 * What the context agent made of the items it was given: a note on each,
 * and what it did about each of your comments.
 */
export const AttentionContext = Schema.Struct({
  notes: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      text: Schema.String,
      recheckAt: Schema.NullOr(Schema.Finite),
      fingerprint: Schema.String,
      /** A review write-up's longer read, as markdown. */
      detail: Schema.optionalKey(Schema.NullOr(Schema.String)),
      /** Whether a review write-up says a maintainer's call comes first. */
      decision: Schema.optionalKey(Schema.Boolean),
      /** The head commit a review write-up read. */
      head: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ).pipe(Schema.check(Schema.isMaxLength(maxContext))),
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      outcome: Schema.String,
      /** A standing instruction it found in the comment, kept as a rule. */
      rule: Schema.NullOr(Schema.String),
    }),
  ).pipe(Schema.check(Schema.isMaxLength(maxContext))),
});

export interface AttentionContext extends Schema.Schema.Type<
  typeof AttentionContext
> {}

/** A tracked repository's title, from its README's first heading. */
export const RepoTitle = Schema.Struct({
  repo: RepoName,
  title: Schema.NullOr(Schema.String),
});

export interface RepoTitle extends Schema.Schema.Type<typeof RepoTitle> {}

/** A name to show a tracked repository by, from a worker's `names` command. */
export const RepoLabel = Schema.Struct({
  repo: RepoName,
  name: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
});

export interface RepoLabel extends Schema.Schema.Type<typeof RepoLabel> {}

/** A commit by its repository and SHA. */
export const CommitRef = Schema.Struct({ repo: RepoName, sha: Schema.String });

export interface CommitRef extends Schema.Schema.Type<typeof CommitRef> {}

export class JobsGroup extends HttpApiGroup.make("jobs")
  .add(
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(JobStatus),
    }),
    /** Each worker's agents, as it last told the server, by worker name. */
    HttpApiEndpoint.get("agents", "/agents", {
      success: Schema.Array(WorkerAgents),
    }),
    /**
     * The worker on the machine the request comes from, as the one that last
     * called from its address, for the dashboard to launch agents there by
     * default. Null when none has.
     */
    HttpApiEndpoint.get("here", "/here", {
      success: Schema.Struct({ worker: Schema.NullOr(Schema.String) }),
    }),
    /**
     * Queue a run, as the run button does. A run of the job for the same
     * release that's still waiting is returned instead of a second one. A job
     * that runs on releases needs one. With `repo`, the run only works on that
     * repository, and a waiting run for it or for every repository is
     * returned instead.
     */
    HttpApiEndpoint.post("run", "/:id/runs", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        release: Schema.optionalKey(Release),
        repo: Schema.optionalKey(RepoName),
      }),
      success: Run,
      error: [JobNotFound, ReleaseRequired, RepoNotScopable],
    }),
    /** Let a parked job be queued again. */
    HttpApiEndpoint.delete("unpark", "/:id/park", {
      params: { id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: JobNotFound,
    }),
    /**
     * Turn a job off, saying why: nothing queues it until it's resumed,
     * though it can still be run by hand. A run already going carries on.
     */
    HttpApiEndpoint.put("pause", "/:id/pause", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
      }),
      success: HttpApiSchema.NoContent,
      error: JobNotFound,
    }),
    /** Turn a paused job back on. */
    HttpApiEndpoint.delete("resume", "/:id/pause", {
      params: { id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: JobNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/jobs")
  .annotateMerge(
    OpenApi.annotations({
      title: "Jobs",
      description: "The jobs the server runs, and starting them by hand",
    }),
  ) {}

export class RunsGroup extends HttpApiGroup.make("runs")
  .add(
    /**
     * The latest runs, newest first. With `before`, a run's id, the page of
     * runs queued before it, for loading older runs as a list scrolls. With
     * `states`, a comma-separated list, only runs in one of them, so a list
     * filtered by state pages through only what it shows. `open` keeps only
     * failures nothing has settled yet, leaving out heal runs and commands,
     * whose failures were seen as they happened. `since` and
     * `until`, in milliseconds, keep the runs queued from one up to the
     * other, such as a single day's.
     */
    HttpApiEndpoint.get("list", "/", {
      query: {
        job: Schema.optional(Schema.String),
        state: Schema.optional(RunState),
        states: Schema.optional(Schema.String),
        open: Schema.optional(Schema.Literals(["true", "false"])),
        limit: Schema.optional(Schema.Int),
        before: Schema.optional(Schema.String),
        since: Schema.optional(Schema.Int),
        until: Schema.optional(Schema.Int),
      },
      success: Schema.Array(Run),
    }),
    HttpApiEndpoint.get("get", "/:id", {
      params: { id: Schema.String },
      success: Run,
      error: RunNotFound,
    }),
    /** A run's log, from after line `after` when it's given. */
    HttpApiEndpoint.get("log", "/:id/log", {
      params: { id: Schema.String },
      query: { after: Schema.optional(Schema.Int) },
      success: Schema.Array(LogLine),
      error: RunNotFound,
    }),
    /**
     * Cancel a run. A queued run is dropped; a running one is marked
     * cancelled, which ends its worker's held heartbeat so it stops straight
     * away. Workers that don't hold heartbeats stop at their next one.
     */
    HttpApiEndpoint.post("cancel", "/:id/cancel", {
      params: { id: Schema.String },
      success: Cancelled,
      error: [RunNotFound, RunFinished],
    }),
    /**
     * Run a finished run again: its job for the same release, or for a heal,
     * the same heal. A parked job runs too, as it does when run by hand. The
     * run is dismissed, as it's been dealt with. Returns the new run. A run
     * of a job that runs on releases with no release is refused, as it can
     * only fail again, and so is one of a job that's no longer in the
     * catalogue, as no worker would take it.
     */
    HttpApiEndpoint.post("retry", "/:id/retry", {
      params: { id: Schema.String },
      success: Run,
      error: [RunNotFound, RunGoing, ReleaseRequired, JobNotFound],
    }),
    /**
     * Clear what a run left for a person: the run stops needing attention
     * and its inbox entry is dismissed.
     */
    HttpApiEndpoint.post("dismiss", "/:id/dismiss", {
      params: { id: Schema.String },
      success: Run,
      error: RunNotFound,
    }),
    /**
     * The schedules on the agent's session a run worked in, as its worker
     * last reported them, with the worker, to change them through commands.
     */
    HttpApiEndpoint.get("schedules", "/:id/schedules", {
      params: { id: Schema.String },
      success: RunSchedules,
      error: RunNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/runs")
  .annotateMerge(
    OpenApi.annotations({
      title: "Runs",
      description: "Each run of a job, newest first, and its log",
    }),
  ) {}

export class ActivityGroup extends HttpApiGroup.make("activity")
  .add(
    /** What happened in the last `hours`, 24 by default. */
    HttpApiEndpoint.get("get", "/", {
      query: { hours: Schema.optional(Schema.FiniteFromString) },
      success: Activity,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/activity")
  .annotateMerge(
    OpenApi.annotations({
      title: "Activity",
      description:
        "What happened lately: how runs ended, the commits they pushed and what needs a person",
    }),
  ) {}

export class TimelineGroup extends HttpApiGroup.make("timeline")
  .add(
    /**
     * The Activity page: issues and pull requests with their latest activity,
     * and commits, pushes and releases on their own, by their latest activity,
     * newest first. With `before`, a page's `next`, the groups after that
     * page. `kinds` and `repos` (each comma-separated) and `who` narrow the
     * groups and the items in them alike.
     */
    HttpApiEndpoint.get("get", "/", {
      query: {
        before: Schema.optional(Schema.String),
        kinds: Schema.optional(Schema.String),
        repos: Schema.optional(Schema.String),
        who: Schema.optional(TimelineWho),
        limit: Schema.optional(Schema.Int),
      },
      success: Timeline,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/timeline")
  .annotateMerge(
    OpenApi.annotations({
      title: "Timeline",
      description:
        "What happened on GitHub over the last 90 days, for the Activity page: everyone's work in the tracked repositories, yours anywhere, and others' on your issues and pull requests",
    }),
  ) {}

export class StatusGroup extends HttpApiGroup.make("status")
  .add(
    /**
     * Upkeep's one status: its health, what needs you and the live workers,
     * which the CLI, the bar and the dashboard all read.
     */
    HttpApiEndpoint.get("get", "/", { success: Status }),
    /**
     * What changes on the server, as server-sent events, for the dashboard to
     * fetch again what it shows. It holds the connection open until the
     * server stops.
     */
    HttpApiEndpoint.get("changes", "/changes", {
      success: HttpApiSchema.StreamSse({ data: StateChange }),
    }),
    /**
     * Answer a permission prompt an agent waits on: allow once, always or
     * deny. The machine's worker replies to OpenCode, and the prompt stops
     * needing you at once. One already answered elsewhere counts as answered.
     */
    HttpApiEndpoint.post("answerPrompt", "/prompts/answer", {
      payload: PromptAnswer,
      success: HttpApiSchema.NoContent,
      error: MachineUnavailable,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/status")
  .annotateMerge(
    OpenApi.annotations({
      title: "Status",
      description: "How Upkeep is as a whole, and what needs you",
    }),
  ) {}

export class CatchUpGroup extends HttpApiGroup.make("catchUp")
  .add(
    /**
     * What changed since you last caught up, not by you. Without `from`, each
     * context starts at its mark, or a week back before its first; with it,
     * both start there.
     */
    HttpApiEndpoint.get("get", "/", {
      query: { from: Schema.optional(Schema.FiniteFromString) },
      success: CatchUp,
    }),
    /** Mark work, personal or both caught up as of when the page was put together. */
    HttpApiEndpoint.post("caughtUp", "/caught-up", {
      payload: CaughtUp,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Bring the page up to date in the background: read new activity unless
     * it was read in the last minute, and sort it into areas when something
     * isn't, each on any worker that takes it. Returns the runs on their
     * way, one already waiting or running counting; none when nothing's
     * needed.
     */
    HttpApiEndpoint.post("refresh", "/refresh", {
      success: Schema.Array(Run),
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/catch-up")
  .annotateMerge(
    OpenApi.annotations({
      title: "Catch up",
      description:
        "What changed since you last caught up, sorted into areas and written up",
    }),
  ) {}

export class AttentionGroup extends HttpApiGroup.make("attention")
  .add(
    /** Every item, and what changed since you last looked. */
    HttpApiEndpoint.get("get", "/", {
      success: Attention,
    }),
    /**
     * Note that you're looking now. Within half an hour of the last look it
     * counts as the same visit, so Since you last looked keeps its start.
     */
    HttpApiEndpoint.post("looked", "/looked", {
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Queue the attention job when its last run is more than a few minutes
     * old and none is waiting. Returns the run queued, or null.
     */
    HttpApiEndpoint.post("refresh", "/refresh", {
      success: Schema.Struct({ run: Schema.NullOr(Run) }),
    }),
    /**
     * Ask a worker to do something once, such as mark a notification read,
     * by queueing a run of the command job. The same command still waiting
     * is returned instead of a second one. Marking read shows on the page at
     * once: its items lose their unread and mention signals, and an item
     * that's only the notification is hidden.
     */
    HttpApiEndpoint.post("command", "/commands", {
      payload: Command,
      success: Run,
    }),
    /**
     * An item's page: the detail last read, and whether a newer one is on
     * its way. With none, or one from before the item's last change, a
     * worker is asked to read it again; the same ask still waiting is reused.
     * An item that's gone has no detail.
     */
    HttpApiEndpoint.get("detail", "/detail", {
      query: { url: Schema.String },
      success: AttentionDetailState,
    }),
    /**
     * Hide an item until anything about it changes, hide it for good, which
     * holds through changes and after it leaves and comes back, or show it
     * again.
     */
    HttpApiEndpoint.post("hide", "/hide", {
      payload: Schema.Struct({ url: Schema.String, hide: AttentionHide }),
      success: HttpApiSchema.NoContent,
    }),
    /** Tell the agent something about an item, for its next run. */
    HttpApiEndpoint.post("comment", "/comments", {
      payload: Schema.Struct({ url: Schema.String, text: Schema.String }),
      success: AttentionComment,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/attention")
  .annotateMerge(
    OpenApi.annotations({
      title: "Attention",
      description:
        "What needs you on GitHub: pull requests, issues and notifications, by section",
    }),
  ) {}

/**
 * A thread in a connected Inbox's Stopped on you, Holding up work or Waiting
 * on you section, for a worker to tell you about.
 */
export const InboxWaiting = Schema.Struct({
  /** The pairing it's in. */
  pairing: Schema.String,
  thread: Schema.String,
  subject: Schema.String,
  project: Schema.NullOr(Schema.String),
  preview: Schema.NullOr(Schema.String),
  /** When its last message came, in milliseconds. */
  lastAt: Schema.Number,
});

export interface InboxWaiting extends Schema.Schema.Type<typeof InboxWaiting> {}

export class WorkGroup extends HttpApiGroup.make("work")
  .add(
    /**
     * Take the oldest waiting run of one of these jobs, if there is one.
     * `agents` is how the worker is set up to heal, which the dashboard shows.
     * With `wait`, a worker with nothing to take is held for up to that many
     * seconds until a run is queued for it. A worker sending an older
     * `protocol` than the server's, or none, is refused before any run is
     * taken.
     */
    HttpApiEndpoint.post("claim", "/claim", {
      payload: Schema.Struct({
        jobs: Schema.Array(JobId),
        agents: Schema.optionalKey(AgentSetup),
        /**
         * The `dot up` stages the worker runs, whatever its lanes ask for
         * right now, any it runs on a cron of its own, and whether it takes
         * nothing else. Missing from older workers, which run every stage but
         * the opt-in ones.
         */
        machine: Schema.optionalKey(WorkerMachine),
        protocol: Schema.optionalKey(Schema.Int),
        wait: Schema.optionalKey(Schema.Int),
      }),
      success: Schema.Struct({ run: Schema.NullOr(Run) }),
      error: WorkerOutdated,
    }),
    /**
     * The binary the server runs, for a worker installed without a package,
     * such as on a machine that isn't Arch, to update itself to the server's
     * version: `upkeep self-update`. Open to a worker the server refuses as
     * older than itself, which is when it's needed. `platform` and `arch` are
     * the worker's, as Node names them; one that isn't the server's gets
     * `BinaryUnavailable`.
     */
    HttpApiEndpoint.get("binary", "/binary", {
      query: { platform: Schema.String, arch: Schema.String },
      success: binaryStream,
      error: BinaryUnavailable,
    }),
    /** Upkeep's one status, for a worker to tell you when something new needs you. */
    HttpApiEndpoint.get("status", "/status", { success: Status }),
    /**
     * A token for the GitHub App's installation, good for at least ten more
     * minutes, for the jobs' own `gh` and `git` calls. None when the server
     * has no App set up, so the worker uses its machine's login.
     */
    HttpApiEndpoint.post("githubToken", "/github-token", {
      success: Schema.NullOr(GitHubToken),
    }),
    /**
     * Tell the server the run is still going. With `wait`, it's held for up
     * to that many seconds, ending early as `RunNotClaimed` when the run is
     * cancelled, so the worker hears of a cancel as it happens.
     */
    HttpApiEndpoint.post("heartbeat", "/runs/:id/heartbeat", {
      params: { id: Schema.String },
      query: { wait: Schema.optional(Schema.FiniteFromString) },
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    HttpApiEndpoint.post("log", "/runs/:id/log", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        lines: Schema.Array(LogEntry).pipe(
          Schema.check(Schema.isMaxLength(maxLogLines)),
        ),
      }),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    HttpApiEndpoint.post("finish", "/runs/:id/finish", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        outcome: Outcome,
        error: Schema.optionalKey(Schema.String),
        /**
         * The consumers that failed, for a bump, or were handed off. Each
         * gets its own heal; without any, a failure heals Upkeep itself.
         */
        consumers: Schema.optionalKey(Schema.Array(RepoName)),
        /**
         * The worker was stopped mid-run, such as by a restart. The server
         * puts the run back in the queue the first time, rather than failing it.
         */
        interrupted: Schema.optionalKey(Schema.Boolean),
      }),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /** Fill in a heal's record as it goes. `action` adds to its actions. */
    HttpApiEndpoint.post("heal", "/runs/:id/heal", {
      params: { id: Schema.String },
      payload: HealUpdate,
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Share the session a heal's agent left, so any worker can open it. One
     * shared before is replaced.
     */
    HttpApiEndpoint.put("shareSession", "/runs/:id/session", {
      params: { id: Schema.String },
      payload: SessionExport,
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /** A session a worker shared, to import before opening it. */
    HttpApiEndpoint.get("session", "/sessions/:id", {
      params: { id: Schema.String },
      success: SessionExport,
      error: SessionNotFound,
    }),
    /** Report a run's summary, a commit it pushed, or that it needs a person. */
    HttpApiEndpoint.post("report", "/runs/:id/report", {
      params: { id: Schema.String },
      payload: RunReport,
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * A heal's record, the run it's healing with the end of its log, the
     * same or similar failures triage has seen before, and the last heals of
     * the same job and target, newest first. Older servers send no earlier
     * heals.
     */
    HttpApiEndpoint.get("healing", "/runs/:id/healing", {
      params: { id: Schema.String },
      success: Schema.Struct({
        heal: Heal,
        run: Run,
        log: Schema.Array(LogLine),
        precedents: Schema.Array(Precedent),
        earlier: Schema.Array(Run).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed([])),
        ),
      }),
      error: [RunNotFound, RunNotClaimed],
    }),
    /** The heals queued since `since`, newest first, for the daily limit. */
    HttpApiEndpoint.get("heals", "/heals", {
      query: { since: Schema.FiniteFromString },
      success: Schema.Array(Run),
    }),
    /**
     * The finished runs queued since `since` that left something for a
     * person and kept an agent's session, newest first: heals, changes and
     * any other agent run, for resuming when the person answers in the Inbox.
     */
    HttpApiEndpoint.get("leftForYou", "/runs/left-for-you", {
      query: { since: Schema.FiniteFromString },
      success: Schema.Array(Run),
    }),
    /** The coordinator's open tasks, so the worker can watch their sessions and panes. */
    HttpApiEndpoint.get("tasks", "/tasks", {
      success: Schema.Array(Task),
    }),
    /**
     * The threads in every connected Inbox that wait on you, so a worker can
     * tell you without the Inbox's own window being open. An Inbox that can't
     * be reached is left out.
     */
    HttpApiEndpoint.get("inboxWaiting", "/inbox/waiting", {
      success: Schema.Array(InboxWaiting),
    }),
    /** The notes agents read now: every one not past its expiry. */
    HttpApiEndpoint.get("notes", "/notes", {
      success: Schema.Array(Note),
    }),
    /** Keep a note an agent in the run wrote, marked as that run's. */
    HttpApiEndpoint.post("addNote", "/runs/:id/notes", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        scope: NoteScope,
        text: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
      }),
      success: Note,
      error: [RunNotFound, RunNotClaimed],
    }),
    /** Flag a note as out of date, as an agent in the run found it. */
    HttpApiEndpoint.post("staleNote", "/runs/:id/notes/:note/stale", {
      params: { id: Schema.String, note: Schema.String },
      payload: Schema.Struct({
        reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
      }),
      success: Note,
      error: [RunNotFound, RunNotClaimed, NoteNotFound],
    }),
    /**
     * Take the entries waiting for the wiki, oldest first, for the run to
     * file: each moves to `filing` so no other run takes it.
     */
    HttpApiEndpoint.post("claimWiki", "/runs/:id/wiki/claim", {
      params: { id: Schema.String },
      success: Schema.Array(WikiEntry),
      error: [RunNotFound, RunNotClaimed],
    }),
    /** Keep the entries an agent in the run sent for the wiki, and queue a `wiki` run. */
    HttpApiEndpoint.post("addWikiEntries", "/runs/:id/wiki/entries", {
      params: { id: Schema.String },
      payload: Schema.Array(WikiEntryInput),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /** What the `sources` job last saw of each source these repositories follow. */
    HttpApiEndpoint.post("sourceStates", "/runs/:id/sources/states", {
      params: { id: Schema.String },
      payload: Schema.Struct({ repos: Schema.Array(Schema.String) }),
      success: Schema.Array(SourceState),
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Keep how each of a repository's links checked, marking a source whose
     * link moved, or was seen for the first time, as pending a review. Links
     * the repository no longer lists are forgotten.
     */
    HttpApiEndpoint.post("recordSourceChecks", "/runs/:id/sources/checks", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        repo: RepoName,
        checks: Schema.Array(SourceCheck),
      }),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Mark every source of these repositories pending a full review, against
     * all it says rather than what changed, for the monthly review.
     */
    HttpApiEndpoint.post("pendFullReviews", "/runs/:id/sources/full", {
      params: { id: Schema.String },
      payload: Schema.Struct({ repos: Schema.Array(Schema.String) }),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Queue a `source-review` for each repository, in order, up to what's
     * left of `daily` reviews in the last 24 hours. Returns those queued and
     * those left for later.
     */
    HttpApiEndpoint.post("queueSourceReviews", "/runs/:id/sources/reviews", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        repos: Schema.Array(RepoName),
        daily: Schema.Int,
      }),
      success: Schema.Struct({
        queued: Schema.Array(Schema.String),
        waiting: Schema.Array(Schema.String),
      }),
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Keep what a source review proposed for a repository, as its mode says:
     * a proposal like one still waiting updates it, one put off comes back,
     * and one dropped before is left dropped.
     */
    HttpApiEndpoint.post("putProposals", "/runs/:id/proposals", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        repo: RepoName,
        mode: ProposalMode,
        proposals: Schema.Array(ProposalInput),
      }),
      success: Schema.Array(Proposal),
      error: [RunNotFound, RunNotClaimed],
    }),
    HttpApiEndpoint.get("proposal", "/runs/:id/proposals/:proposal", {
      params: { id: Schema.String, proposal: Schema.String },
      success: Proposal,
      error: [RunNotFound, RunNotClaimed, ProposalNotFound],
    }),
    HttpApiEndpoint.post("updateProposal", "/runs/:id/proposals/:proposal", {
      params: { id: Schema.String, proposal: Schema.String },
      payload: ProposalUpdate,
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed, ProposalNotFound],
    }),
    /**
     * The proposals for this worker to ask you about in the Inbox: those
     * waiting that no worker asks yet, or this one does, leaving out one an
     * agent is rewriting, and those it asked whose outcome isn't said yet.
     */
    HttpApiEndpoint.get("proposalsAsking", "/proposals/asking", {
      success: Schema.Array(Proposal),
    }),
    /** Take a proposal to ask about, so only one worker does: whether it got it. */
    HttpApiEndpoint.post("proposalTake", "/proposals/:proposal/take", {
      params: { proposal: Schema.String },
      success: Schema.Struct({ taken: Schema.Boolean }),
    }),
    /**
     * Where a proposal was asked about in the Inbox, or null once what came
     * of your answer is said there, and the thread it was asked in.
     */
    HttpApiEndpoint.post("proposalAsked", "/proposals/:proposal/asked", {
      params: { proposal: Schema.String },
      payload: Schema.Struct({
        asked: Schema.NullOr(Schema.String),
        thread: Schema.NullOr(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
      error: ProposalNotFound,
    }),
    /**
     * Your answer to a proposal, as its Inbox question gave it, taken as the
     * dashboard's is: whether it was still waiting, so it was taken.
     */
    HttpApiEndpoint.post("proposalAnswer", "/proposals/:proposal/answer", {
      params: { proposal: Schema.String },
      payload: ProposalAnswer,
      success: Schema.Struct({ taken: Schema.Boolean, proposal: Proposal }),
      error: ProposalNotFound,
    }),
    /** A review of these sources of a repository is done. */
    HttpApiEndpoint.post("settleSourceReview", "/runs/:id/sources/settle", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        repo: RepoName,
        sources: Schema.Array(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Replace the wiki's pages with these, as the run read them from the
     * vault after filing, so search and the dashboard read the wiki as it is.
     */
    HttpApiEndpoint.put("putWikiPages", "/runs/:id/wiki/pages", {
      params: { id: Schema.String },
      payload: Schema.Array(WikiPage.mapFields(Struct.omit(["at"]))),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Say how the run's entries went: filed in a commit, failed and why, or
     * back in the queue when the run failed around its agent.
     */
    HttpApiEndpoint.post("settleWiki", "/runs/:id/wiki", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        ids: Schema.Array(Schema.String),
        state: Schema.Literals(["filed", "failed", "queued"]),
        commit: Schema.NullOr(Schema.String),
        note: Schema.NullOr(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
      error: [RunNotFound, RunNotClaimed],
    }),
    /** Record a decision the decision model made on a regression check. */
    HttpApiEndpoint.post(
      "regressionDecision",
      "/runs/:id/regression-decisions",
      {
        params: { id: Schema.String },
        payload: RegressionDecision,
        success: HttpApiSchema.NoContent,
        error: [RunNotFound, RunNotClaimed],
      },
    ),
    /**
     * How many regression decisions `model` made since `since`, across every
     * worker, for their daily limit.
     */
    HttpApiEndpoint.get("regressionDecisions", "/regression-decisions", {
      query: { since: Schema.FiniteFromString, model: Schema.String },
      success: Schema.Struct({ count: Schema.Int }),
    }),
    /**
     * How likely `model` last thought an update is to change an app, when it
     * decided since `since` on any worker, so a run narrowed to one
     * repository reuses what another run asked rather than asking again.
     */
    HttpApiEndpoint.get("regressionDecided", "/regression-decisions/latest", {
      query: {
        package: Schema.String,
        from: Schema.String,
        to: Schema.String,
        model: Schema.String,
        since: Schema.FiniteFromString,
      },
      success: Schema.Struct({ probability: Schema.NullOr(Schema.Number) }),
    }),
    /** The parked jobs, for a worker's own status. */
    HttpApiEndpoint.get("parked", "/parked", {
      success: Schema.Array(Schema.Struct({ job: JobId, ...Parked.fields })),
    }),
    /**
     * Queue the failed job again for a heal, for the same release, linked to
     * the failed run as its retry. Nothing is queued while the job is parked.
     */
    HttpApiEndpoint.post("retry", "/runs/:id/retry", {
      params: { id: Schema.String },
      success: Schema.Struct({ run: Schema.NullOr(Run) }),
      error: [RunNotFound, RunNotClaimed],
    }),
    /**
     * Park a job, so nothing queues it until it's unparked. With its triage
     * issue, resolving that issue unparks it.
     */
    HttpApiEndpoint.post("park", "/park/:job", {
      params: { job: Schema.String },
      payload: Schema.Struct({
        reason: Schema.String,
        issue: Schema.optionalKey(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
      error: JobNotFound,
    }),
    /**
     * The repositories opted into a job, which are all it works on, or every
     * tracked repository without `job`.
     */
    HttpApiEndpoint.get("repos", "/repos", {
      query: { job: Schema.optional(JobId) },
      success: Schema.Array(RepoName),
    }),
    /** Record tracked repositories' titles, which the watch job reads. */
    HttpApiEndpoint.post("titles", "/repos/titles", {
      payload: Schema.Struct({
        titles: Schema.Array(RepoTitle).pipe(
          Schema.check(Schema.isMaxLength(maxCommits)),
        ),
      }),
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Record the names to show tracked repositories by, from a worker's
     * `names` command. A name set by hand is kept.
     */
    HttpApiEndpoint.post("names", "/repos/names", {
      payload: Schema.Struct({
        names: Schema.Array(RepoLabel).pipe(
          Schema.check(Schema.isMaxLength(maxCommits)),
        ),
      }),
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Which of these commits the inbox has, for a watch job from before its
     * What changed was dropped: every one, so it reads no more of them.
     */
    HttpApiEndpoint.post("known", "/inbox/known", {
      payload: Schema.Struct({
        commits: Schema.Array(CommitRef).pipe(
          Schema.check(Schema.isMaxLength(maxCommits)),
        ),
      }),
      success: Schema.Struct({ known: Schema.Array(CommitRef) }),
    }),
    /**
     * Commits a watch job from before the inbox's What changed was dropped
     * found. None is kept, so `added` is always 0.
     */
    HttpApiEndpoint.post("seen", "/inbox/seen", {
      payload: Schema.Struct({
        commits: Schema.Array(Change).pipe(
          Schema.check(Schema.isMaxLength(maxCommits)),
        ),
      }),
      success: Schema.Struct({ added: Schema.Int }),
    }),
    /**
     * What happened on GitHub, for the Activity page, with the login the job
     * read it as, which tells your activity from others'. An item already
     * kept only has its issue or pull request brought up to date. `added`
     * is how many were new.
     */
    HttpApiEndpoint.post("timeline", "/timeline", {
      payload: Schema.Struct({
        login: Schema.String,
        items: Schema.Array(TimelineItem).pipe(
          Schema.check(Schema.isMaxLength(maxTimelineItems)),
        ),
      }),
      success: Schema.Struct({ added: Schema.Int }),
    }),
    /** Which of these Activity items are already kept. */
    HttpApiEndpoint.post("timelineKnown", "/timeline/known", {
      payload: Schema.Struct({
        ids: Schema.Array(Schema.String).pipe(
          Schema.check(Schema.isMaxLength(maxTimelineItems)),
        ),
      }),
      success: Schema.Struct({ known: Schema.Array(Schema.String) }),
    }),
    /**
     * What the attention job found. The server keeps each item, records what
     * moved on the ones that changed, and drops the ones that went.
     */
    HttpApiEndpoint.post("attention", "/attention", {
      payload: AttentionSnapshot,
      success: Schema.Struct({
        added: Schema.Int,
        changed: Schema.Int,
        gone: Schema.Int,
      }),
    }),
    /** The Attention page as the dashboard reads it, for the context agent. */
    HttpApiEndpoint.get("attentionPage", "/attention", {
      success: Attention,
    }),
    /** What the context agent made of the items and groups it was given. */
    HttpApiEndpoint.post("attentionContext", "/attention/context", {
      payload: AttentionContext,
      success: HttpApiSchema.NoContent,
    }),
    /** An item's page as a worker read it, replacing the one kept. */
    HttpApiEndpoint.post("attentionDetail", "/attention/detail", {
      payload: AttentionDetail,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * The catch-up job's rules, from the worker's settings, which the server
     * keeps to sort what comes in between its runs.
     */
    HttpApiEndpoint.post("catchUpRules", "/catch-up/rules", {
      payload: CatchUpRules,
      success: HttpApiSchema.NoContent,
    }),
    /** The catch-up job's calls on which groups belong in which areas. */
    HttpApiEndpoint.post("catchUpPlacements", "/catch-up/placements", {
      payload: CatchUpPlacements,
      success: HttpApiSchema.NoContent,
    }),
    /** Every call the catch-up job has made, so it doesn't ask again. */
    HttpApiEndpoint.get("catchUpPlaced", "/catch-up/placements", {
      success: Schema.Array(CatchUpPlacement),
    }),
    /** The Catch up page as the dashboard reads it, for the catch-up job. */
    HttpApiEndpoint.get("catchUpPage", "/catch-up", {
      success: CatchUp,
    }),
    /**
     * The repositories a bump found using a repository, which replace what
     * was kept for it. The Catch up page groups personal repositories by them.
     */
    HttpApiEndpoint.post("consumers", "/consumers", {
      payload: RepoConsumers,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * The latest release of each repository. The server queues every job
     * that runs on releases for each one that changed, and only records a
     * repository it sees for the first time. `queued` is the runs it added.
     */
    HttpApiEndpoint.post("releases", "/releases", {
      payload: Schema.Struct({
        releases: Schema.Array(Release).pipe(
          Schema.check(Schema.isMaxLength(maxReleases)),
        ),
      }),
      success: Schema.Struct({ queued: Schema.Array(Run) }),
    }),
    /**
     * The held skill changes still open, and those that ended in the last
     * 30 days, newest first.
     */
    HttpApiEndpoint.get("skillChanges", "/skills/changes", {
      success: Schema.Array(SkillChange),
    }),
    HttpApiEndpoint.get("skillChange", "/skills/changes/:id", {
      params: { id: Schema.String },
      success: SkillChange,
      error: SkillChangeNotFound,
    }),
    /**
     * Keep a skill change, as the worker running its agent. One now waiting
     * drops any older one waiting on the same title, so each holds one.
     */
    HttpApiEndpoint.put("putSkillChange", "/skills/changes/:id", {
      params: { id: Schema.String },
      payload: SkillChangeInput,
      success: HttpApiSchema.NoContent,
    }),
    HttpApiEndpoint.post("skillChangeState", "/skills/changes/:id/state", {
      params: { id: Schema.String },
      payload: SkillChangeStateUpdate,
      success: HttpApiSchema.NoContent,
      error: SkillChangeNotFound,
    }),
    /**
     * Hold an assist draft, as the worker that made it. One for a URL drops
     * any older one still waiting there.
     */
    HttpApiEndpoint.put("putAssistDraft", "/assist/drafts/:id", {
      params: { id: Schema.String },
      payload: AssistDraftInput,
      success: HttpApiSchema.NoContent,
    }),
    /** The drafts this worker made that are waiting for your answer. */
    HttpApiEndpoint.get("assistDrafts", "/assist/drafts", {
      success: Schema.Array(AssistDraft),
    }),
    /**
     * The drafts this worker made that were posted, dropped or failed in the
     * last 14 days, so a reply you write after one ended is answered.
     */
    HttpApiEndpoint.get("endedAssistDrafts", "/assist/ended-drafts", {
      success: Schema.Array(AssistDraft),
    }),
    /**
     * What triage has seen that matches an issue's terms, such as its
     * repository's name, for an assist run's `triage`. The worker never
     * holds triage's token, and machines' names never leave the server.
     */
    HttpApiEndpoint.post("assistTriage", "/assist/triage", {
      payload: Schema.Struct({ terms: Schema.Array(Schema.String) }),
      success: Schema.Array(AssistTriageMatch),
    }),
    /** One draft, whatever its state, such as the one a redraft redoes. */
    HttpApiEndpoint.get("assistDraft", "/assist/drafts/:id", {
      params: { id: Schema.String },
      success: AssistDraft,
      error: AssistDraftNotFound,
    }),
    /** Record the Inbox thread a draft was sent to. */
    HttpApiEndpoint.post("assistDraftThread", "/assist/drafts/:id/thread", {
      params: { id: Schema.String },
      payload: Schema.Struct({ thread: Schema.String }),
      success: HttpApiSchema.NoContent,
      error: AssistDraftNotFound,
    }),
    /**
     * Your answer to a draft, as the worker read it in the Inbox. Approve has
     * the server post it as the bot, which only the server can; revise
     * queues a run to draft it again with your note; drop ends it. A draft
     * that isn't waiting any more is returned as it is, so an answer read
     * twice doesn't post twice.
     */
    HttpApiEndpoint.post("assistDraftAnswer", "/assist/drafts/:id/answer", {
      params: { id: Schema.String },
      payload: AssistAnswer,
      success: AssistAnswered,
      error: [AssistDraftNotFound, AssistPostError],
    }),
    /**
     * Queue a `skill-*` command as a run of the skill-change job. The same
     * command still waiting is returned instead of a second one.
     */
    HttpApiEndpoint.post("skillCommand", "/skills/commands", {
      payload: Command,
      success: Run,
    }),
    /** Keep a repository's skills as the worker just read them. */
    HttpApiEndpoint.put("putSkills", "/skills/snapshot", {
      payload: SkillsSnapshot,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Keep a repository's release comparison as the worker just read it. The
     * server keeps your choices that still apply, and the last complete
     * comparison through an incomplete or failed one.
     */
    HttpApiEndpoint.put("putRelease", "/releases/scan", {
      payload: ReleaseScan,
      success: HttpApiSchema.NoContent,
    }),
    /** A repository on the Releases page, for an agent's brief. */
    HttpApiEndpoint.get("release", "/releases/:owner/:name", {
      params: { owner: Schema.String, name: Schema.String },
      success: ReleaseEntry,
      error: ReleaseNotFound,
    }),
    /** Keep the Omarchy theme the worker's desktop just switched to. */
    HttpApiEndpoint.put("putTheme", "/theme", {
      payload: OmarchyTheme,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Keep the permission prompts OpenCode agents on the worker's machine
     * have left waiting, replacing the last set it sent.
     */
    HttpApiEndpoint.put("putPrompts", "/prompts", {
      payload: PermissionPrompts,
      success: HttpApiSchema.NoContent,
    }),
    /** Answer a permission prompt from a phone notification, as the dashboard does. */
    HttpApiEndpoint.post("answerPrompt", "/prompts/answer", {
      payload: PromptAnswer,
      success: HttpApiSchema.NoContent,
      error: MachineUnavailable,
    }),
    /**
     * Keep the check-ins on the long turns still running on the worker's
     * machine, replacing the last set it sent. A new one on a session linked
     * to a task becomes the task's summary; a stuck one with no coordinator
     * to wake needs you until it settles.
     */
    HttpApiEndpoint.put("putCheckIns", "/check-ins", {
      payload: CheckIns,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * The sessions this worker's agents ran in lately, for it to report
     * what's scheduled on them.
     */
    HttpApiEndpoint.get("sessions", "/sessions", {
      success: Schema.Array(WorkerSession),
    }),
    /**
     * Keep the schedules on this worker's agents' sessions, replacing the
     * last set it sent.
     */
    HttpApiEndpoint.put("putSchedules", "/schedules", {
      payload: SessionSchedules,
      success: HttpApiSchema.NoContent,
    }),
    /** Shepherd's pull requests, such as those waiting for you to pick a setting. */
    HttpApiEndpoint.get("shepherd", "/shepherd", { success: Shepherd }),
    /**
     * Your answer to someone else's pull request joining, as a notification's
     * button gave it: a setting for it, or remove it.
     */
    HttpApiEndpoint.post("shepherdAnswer", "/shepherd/prs/:id/answer", {
      params: shepherdPr,
      payload: ShepherdAnswer,
      success: HttpApiSchema.NoContent,
      error: ShepherdPrNotFound,
    }),
    /**
     * What a Shepherd pass saw: branches whose pull request opened, pull
     * requests that merged or closed, and what happened on the rest. A pull
     * request no longer kept is skipped.
     */
    HttpApiEndpoint.post("shepherdReport", "/shepherd/report", {
      payload: Schema.Struct({ prs: Schema.Array(ShepherdSeen) }),
      success: ShepherdReported,
    }),
    /**
     * Take the next fix, as the run `id`: the pull request waiting longest
     * with trusted events no fix has taken up, with every other Shepherd
     * pull request in its stack, one fix per stack at a time. Null when
     * nothing waits.
     */
    HttpApiEndpoint.post("shepherdClaim", "/shepherd/fixes/:id/claim", {
      params: { id: Schema.String },
      success: Schema.NullOr(ShepherdClaim),
    }),
    /** End the fix the run `id` took, with what came of it. */
    HttpApiEndpoint.post("shepherdFinish", "/shepherd/fixes/:id/finish", {
      params: { id: Schema.String },
      payload: ShepherdFixResult,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * This worker's fixes to report in the Inbox, and its held ones waiting
     * on an answer or for it to act on one, oldest first.
     */
    HttpApiEndpoint.get("shepherdReports", "/shepherd/reports", {
      success: Schema.Array(ShepherdReport),
    }),
    /** The pull requests Shepherd let go of, still to be told in the Inbox. */
    HttpApiEndpoint.get("shepherdEnded", "/shepherd/ended", {
      success: Schema.Array(ShepherdEnded),
    }),
    /**
     * Take one to tell, so only one worker does: whether it was still there
     * to take.
     */
    HttpApiEndpoint.post("shepherdEndedTake", "/shepherd/ended/:id/take", {
      params: { id: Schema.String },
      success: Schema.Struct({ taken: Schema.Boolean }),
    }),
    /**
     * The pull requests this worker's fixes stopped, still to ask you about
     * in the Inbox or waiting on your answer.
     */
    HttpApiEndpoint.get("shepherdStops", "/shepherd/stops", {
      success: Schema.Array(ShepherdStop),
    }),
    /**
     * Where a stop was asked about in the Inbox, and the thread Shepherd
     * opened for its pull request when it had none to ask in.
     */
    HttpApiEndpoint.post("shepherdStopAsked", "/shepherd/stops/:id/asked", {
      params: shepherdPr,
      payload: Schema.Struct({
        asked: Schema.String,
        thread: Schema.NullOr(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Your answer to a stop, as its Inbox question gave it: whether it's
     * still stopped and waiting on it, so it was taken.
     */
    HttpApiEndpoint.post("shepherdStopAnswer", "/shepherd/stops/:id/answer", {
      params: shepherdPr,
      payload: ShepherdStopAnswer,
      success: Schema.Struct({ taken: Schema.Boolean }),
    }),
    /**
     * Where a fix was reported in the Inbox, and the thread Shepherd opened
     * for its pull request when it had none to report in.
     */
    HttpApiEndpoint.post("shepherdReported", "/shepherd/fixes/:id/reported", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        reported: Schema.String,
        thread: Schema.NullOr(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
    }),
    /** Your answer to a held fix, as its Inbox question gave it. */
    HttpApiEndpoint.post("shepherdFixAnswer", "/shepherd/fixes/:id/answer", {
      params: { id: Schema.String },
      payload: ShepherdFixAnswer,
      success: ShepherdFix,
      error: ShepherdFixNotFound,
    }),
    /** What came of your answer to a held fix, once its worker acted on it. */
    HttpApiEndpoint.post("shepherdSettle", "/shepherd/fixes/:id/settle", {
      params: { id: Schema.String },
      payload: ShepherdSettle,
      success: HttpApiSchema.NoContent,
    }),
    /**
     * Ask another machine's worker about the headless workers it runs for a
     * coordinator here, as the watcher does, through the machine's channel.
     */
    HttpApiEndpoint.post("machineWorkers", "/machines/:machine/workers/:op", {
      params: machineCallParams,
      payload: MachineCall,
      success: MachineCall,
      error: MachineUnavailable,
    }),
    /** Read one report's definition and last run context for a worker run. */
    HttpApiEndpoint.get("reportContext", "/runs/:id/reports/:report", {
      params: { id: Schema.String, report: ReportId },
      success: WorkerReportContext,
      error: [RunNotFound, RunNotClaimed, ReportNotFound],
    }),
    /** Save a finished report entry from a worker run. */
    HttpApiEndpoint.post(
      "putReportEntry",
      "/runs/:id/reports/:report/entries",
      {
        params: { id: Schema.String, report: ReportId },
        payload: PutReportEntry,
        success: ReportEntrySummary,
        error: [RunNotFound, RunNotClaimed, ReportNotFound],
      },
    ),
    /**
     * The events on a machine that may change its headless workers' states,
     * as they happen, through its channel, until it goes offline. The
     * watcher follows these rather than asking the machine over and over.
     */
    HttpApiEndpoint.get("machineEvents", "/machines/:machine/events", {
      params: { machine: Schema.String },
      success: HttpApiSchema.StreamSse({
        data: MachineEvent,
        keepAlive: "25 seconds",
      }),
    }),
  )
  .middleware(WorkerAuthorization)
  .prefix("/api/work")
  .annotateMerge(
    OpenApi.annotations({
      title: "Work",
      description:
        "Runs for workers to take, their logs and outcomes, and the releases they find",
    }),
  ) {}

export class ReposGroup extends HttpApiGroup.make("repos")
  .add(
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(TrackedRepo),
    }),
    /**
     * Track a repository, or change the jobs it's opted into. Without `jobs`
     * it's opted into every job that works on repositories.
     */
    HttpApiEndpoint.put("track", "/:owner/:name", {
      params: { owner: Schema.String, name: Schema.String },
      payload: Schema.Struct({ jobs: Schema.optionalKey(Schema.Array(JobId)) }),
      success: TrackedRepo,
      error: UntrackedJobs,
    }),
    /**
     * Set the name a repository shows by, over its title and any name a
     * worker gives it. Null clears it, so a worker's name or the title shows.
     */
    HttpApiEndpoint.patch("rename", "/:owner/:name", {
      params: { owner: Schema.String, name: Schema.String },
      payload: Schema.Struct({
        name: Schema.NullOr(
          Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
        ),
      }),
      success: TrackedRepo,
      error: RepoNotTracked,
    }),
    /** Stop tracking a repository, so no job works on it. */
    HttpApiEndpoint.delete("untrack", "/:owner/:name", {
      params: { owner: Schema.String, name: Schema.String },
      success: HttpApiSchema.NoContent,
      error: RepoNotTracked,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/repos")
  .annotateMerge(
    OpenApi.annotations({
      title: "Repositories",
      description:
        "The repositories Upkeep looks after and the jobs each is opted into",
    }),
  ) {}

export class SkillsGroup extends HttpApiGroup.make("skills")
  .add(
    /** Each repository's skills, their held changes, and the workers. */
    HttpApiEndpoint.get("get", "/", {
      success: SkillsPage,
    }),
    /** Land a held change, on any worker. */
    HttpApiEndpoint.post("approve", "/changes/:id/approve", {
      params: { id: Schema.String },
      success: Run,
      error: SkillChangeNotFound,
    }),
    /**
     * Ask for more on a held change. With `here`, its session resumes on the
     * worker it ran on; without, any worker starts again from its patch.
     */
    HttpApiEndpoint.post("revise", "/changes/:id/revise", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        comment: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(4000),
        ),
        here: Schema.Boolean,
      }),
      success: Run,
      error: SkillChangeNotFound,
    }),
    /** Drop a held change. */
    HttpApiEndpoint.post("drop", "/changes/:id/drop", {
      params: { id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: SkillChangeNotFound,
    }),
    /** Open an agent on a held change in its checkout, on its worker. */
    HttpApiEndpoint.post("open", "/changes/:id/open", {
      params: { id: Schema.String },
      success: Run,
      error: SkillChangeNotFound,
    }),
    /** Ask an agent for a change to a skill, held for your approval. */
    HttpApiEndpoint.post("request", "/requests", {
      payload: Schema.Struct({
        repo: RepoName,
        skill: Schema.String.check(Schema.isMinLength(1)),
        prompt: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(4000),
        ),
      }),
      success: Run,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/skills")
  .annotateMerge(
    OpenApi.annotations({
      title: "Skills",
      description:
        "The shared skills, how each stands, and the changes agents made to them, held for approval",
    }),
  ) {}

/** Who to act on: a repository and the comparison the page showed of it. */
const ReleaseTarget = {
  owner: Schema.String,
  name: Schema.String,
};

export class ReleasesGroup extends HttpApiGroup.make("releases")
  .add(
    /** Each repository tracked for the unreleased job, and the workers. */
    HttpApiEndpoint.get("get", "/", {
      success: ReleasesPage,
    }),
    /**
     * Choose an impact for some of a comparison's findings, or `overall` for
     * all of it, or clear a choice with `auto`. Bound to the comparison the
     * page showed, so a stale page is refused.
     */
    HttpApiEndpoint.post("review", "/:owner/:name/review", {
      params: ReleaseTarget,
      payload: Schema.Struct({
        snapshot: Schema.String,
        targets: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
        impact: Schema.Union([Impact, Schema.Literal("auto")]),
      }),
      success: ReleaseEntry,
      error: [ReleaseNotFound, ReleaseStale],
    }),
    /** Read the repository again, now. */
    HttpApiEndpoint.post("refresh", "/:owner/:name/refresh", {
      params: ReleaseTarget,
      success: Run,
      error: ReleaseNotFound,
    }),
    /** Open an agent to prepare and publish the release, on the worker named. */
    HttpApiEndpoint.post("agent", "/:owner/:name/agent", {
      params: ReleaseTarget,
      payload: Schema.Struct({
        snapshot: Schema.String,
        worker: Schema.String,
      }),
      success: Run,
      error: [ReleaseNotFound, ReleaseStale],
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/releases")
  .annotateMerge(
    OpenApi.annotations({
      title: "Releases",
      description:
        "What changed since each repository's last stable release, the release it needs, and an agent to publish it",
    }),
  ) {}

export class NotesGroup extends HttpApiGroup.make("notes")
  .add(
    /** Every note, those past their expiry too, oldest first. */
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(Note),
    }),
    /**
     * Keep a note. An agent passes its run, which marks the note as its own;
     * without one it's yours.
     */
    HttpApiEndpoint.post("add", "/", {
      payload: Schema.Struct({
        scope: NoteScope,
        text: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
        expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
        run: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
      success: Note,
    }),
    /** Change a note's text or expiry, which also clears its out-of-date flag. */
    HttpApiEndpoint.patch("edit", "/:id", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        text: Schema.optionalKey(
          Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
        ),
        expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
      }),
      success: Note,
      error: NoteNotFound,
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: NoteNotFound,
    }),
    /**
     * Say a note no longer holds, and why. It asks you whether to drop it,
     * and agents keep reading it, with why, until you do.
     */
    HttpApiEndpoint.post("stale", "/:id/stale", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
        run: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
      success: Note,
      error: NoteNotFound,
    }),
    /** Keep a note an agent said is out of date, clearing the flag. */
    HttpApiEndpoint.delete("keep", "/:id/stale", {
      params: { id: Schema.String },
      success: Note,
      error: NoteNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/notes")
  .annotateMerge(
    OpenApi.annotations({
      title: "Notes",
      description:
        "Standing notes the agents read, for a repository, Upkeep itself or the attention agent",
    }),
  ) {}

/**
 * A link to add to a task. `machine` is the machine a session or pane is on,
 * by its name (matched against hc's machines), left out or null for here.
 */
export const TaskLinkInput = Schema.Struct({
  kind: TaskLink.fields.kind,
  ref: TaskLink.fields.ref,
  machine: Schema.optionalKey(TaskLink.fields.machine),
});

export interface TaskLinkInput extends Schema.Schema.Type<
  typeof TaskLinkInput
> {}

/**
 * Take an OpenCode session, or an agent in an hc terminal, on as a worker
 * of a task: `ref` is the session id or the terminal's address, `machine`
 * the machine it's on, left out for the server's own, and `coordinator` the
 * taking coordinator's own session, linked to the task so it owns the
 * worker's updates.
 */
export const TaskTake = Schema.Struct({
  kind: Schema.Literals(["session", "pane"]),
  ref: TaskLink.fields.ref,
  machine: Schema.optionalKey(TaskLink.fields.machine),
  coordinator: Schema.optionalKey(Schema.String),
});

export interface TaskTake extends Schema.Schema.Type<typeof TaskTake> {}

/** What taking a session on gives back. */
export const TaskTaken = Schema.Struct({
  task: Task,
  /** The tasks it was followed under before, now without it. */
  movedFrom: Schema.Array(
    Schema.Struct({ task: Schema.String, title: Schema.String }),
  ),
  /** Its history in compact form: title, directory, state, recent exchanges, what it was doing and what it waits on. */
  catchUp: Schema.String,
});

export interface TaskTaken extends Schema.Schema.Type<typeof TaskTaken> {}

/** A new task: `working` unless `state` says otherwise. */
export const TaskAdd = Schema.Struct({
  title: Task.fields.title,
  state: Schema.optionalKey(TaskState),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  links: Schema.optionalKey(Schema.Array(TaskLinkInput)),
});

export interface TaskAdd extends Schema.Schema.Type<typeof TaskAdd> {}

/** What to change on a task; a null summary clears it. */
export const TaskEdit = Schema.Struct({
  title: Schema.optionalKey(Task.fields.title),
  state: Schema.optionalKey(TaskState),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface TaskEdit extends Schema.Schema.Type<typeof TaskEdit> {}

/** A model and optional reasoning variant selected on an OpenCode session. */
export const ChatModelRef = Schema.Struct({
  providerID: Schema.String,
  id: Schema.String,
  variant: Schema.optionalKey(Schema.String),
});

export interface ChatModelRef extends Schema.Schema.Type<typeof ChatModelRef> {}

/**
 * Context window pressure computed from a session's latest completed
 * assistant message after any compaction, compared against the selected
 * model's context and input limits.
 */
export const SessionContext = Schema.Struct({
  usedTokens: Schema.NullOr(Schema.Number),
  inputTokens: Schema.NullOr(Schema.Number),
  windowTokens: Schema.NullOr(Schema.Number),
  inputLimitTokens: Schema.NullOr(Schema.Number),
  percent: Schema.NullOr(Schema.Number),
  inputPercent: Schema.NullOr(Schema.Number),
  pressurePercent: Schema.NullOr(Schema.Number),
  limitingBudget: Schema.NullOr(Schema.Literals(["context", "input"])),
  pressure: Schema.Literals([
    "unknown",
    "below-threshold",
    "review",
    "at-limit",
  ]),
  reason: Schema.NullOr(Schema.String),
});

export interface SessionContext extends Schema.Schema.Type<
  typeof SessionContext
> {}

export const ChatSessionState = Schema.Literals([
  "working",
  "blocked",
  "idle",
  "finished",
]);

export type ChatSessionState = Schema.Schema.Type<typeof ChatSessionState>;

export const TaskSessionState = Schema.Literals([
  "running",
  "blocked",
  "succeeded",
  "failed",
  "interrupted",
  "idle",
  "archived",
]);

export type TaskSessionState = Schema.Schema.Type<typeof TaskSessionState>;

/**
 * A linked OpenCode session resolved from OpenCode's background service on
 * the server's machine, so tasks show each worker's title, model, context
 * pressure and live state instead of a bare `ses_` ID.
 */
export const TaskSession = Schema.Struct({
  id: Schema.String,
  machine: Schema.String,
  title: Schema.String,
  agent: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  modelName: Schema.NullOr(Schema.String),
  modelRef: Schema.optionalKey(ChatModelRef),
  parentID: Schema.NullOr(Schema.String),
  directory: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  state: TaskSessionState,
  stateSince: Schema.Number,
  createdAt: Schema.Number,
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  updatedAt: Schema.Number,
  costUsd: Schema.NullOr(Schema.Number),
  messageCount: Schema.NullOr(Schema.Number),
  context: SessionContext,
});

export interface TaskSession extends Schema.Schema.Type<typeof TaskSession> {}

/** A file sent with a chat message or capture: a `data:` URL (or `file:`/`media:` URI), up to 20 MB. */
export const ChatAttachmentInput = Schema.Struct({
  uri: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});

export interface ChatAttachmentInput extends Schema.Schema.Type<
  typeof ChatAttachmentInput
> {}

/** A quick note, URL or idea captured from the dashboard or share sheet for the general agent. */
export const TaskCaptureInput = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(12_000)),
  repo: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  files: Schema.optionalKey(Schema.Array(ChatAttachmentInput)),
}).check(
  Schema.makeFilter(({ text, files }) =>
    text.trim().length > 0 || (files !== undefined && files.length > 0)
      ? undefined
      : "A capture needs text or an attachment",
  ),
);

export interface TaskCaptureInput extends Schema.Schema.Type<
  typeof TaskCaptureInput
> {}

/** The task created for a capture and the coordinator session that picked it up. */
export const TaskCaptured = Schema.Struct({
  task: Task,
  sessionId: Schema.NullOr(Schema.String),
});

export interface TaskCaptured extends Schema.Schema.Type<typeof TaskCaptured> {}

export class TasksGroup extends HttpApiGroup.make("tasks")
  .add(
    /**
     * The tasks still open, newest updated first, or with `all` the done and
     * failed ones too.
     */
    HttpApiEndpoint.get("list", "/", {
      query: { all: Schema.optional(Schema.Literals(["true", "false"])) },
      success: Schema.Array(Task),
    }),
    /**
     * Every OpenCode session linked to a task, resolved from OpenCode's
     * service on the server's machine. Empty when OpenCode isn't running here.
     */
    HttpApiEndpoint.get("sessions", "/sessions", {
      success: Schema.Array(TaskSession),
    }),
    HttpApiEndpoint.get("get", "/:id", {
      params: { id: Schema.String },
      success: Task,
      error: TaskNotFound,
    }),
    /** Start a task, with what already belongs to it. */
    HttpApiEndpoint.post("add", "/", {
      payload: TaskAdd,
      success: Task,
    }),
    /**
     * Capture a note, idea or link as a coordinator task and immediately hand
     * it to the general agent to triage and research.
     */
    HttpApiEndpoint.post("capture", "/capture", {
      payload: TaskCaptureInput,
      success: TaskCaptured,
      error: ChatUnavailable,
    }),
    /**
     * Change a task's title, state or summary. Moving it to done or failed
     * marks when it ended; moving it back clears that.
     */
    HttpApiEndpoint.patch("edit", "/:id", {
      params: { id: Schema.String },
      payload: TaskEdit,
      success: Task,
      error: TaskNotFound,
    }),
    /**
     * Link something to a task. Linking the same kind and ref again only
     * changes its machine.
     */
    HttpApiEndpoint.post("link", "/:id/links", {
      params: { id: Schema.String },
      payload: TaskLinkInput,
      success: Task,
      error: TaskNotFound,
    }),
    /**
     * Take a session or pane on as a worker of a task: link it, link the
     * taking coordinator, take it off every other task that followed it, and
     * give back its history to catch up on. A coordinator's own session is
     * refused.
     */
    HttpApiEndpoint.post("take", "/:id/take", {
      params: { id: Schema.String },
      payload: TaskTake,
      success: TaskTaken,
      error: [TaskNotFound, TakeRefused, ChatUnavailable],
    }),
    /** Take a link off a task; one it doesn't have changes nothing. */
    HttpApiEndpoint.delete("unlink", "/:id/links", {
      params: { id: Schema.String },
      payload: Schema.Struct({
        kind: TaskLink.fields.kind,
        ref: TaskLink.fields.ref,
      }),
      success: Task,
      error: TaskNotFound,
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: TaskNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/tasks")
  .annotateMerge(
    OpenApi.annotations({
      title: "Tasks",
      description:
        "Work handed to the coordinator agent, where each stands and what belongs to it",
    }),
  ) {}

/** An available chat model from OpenCode's service, with its variants and OpenCode picker state. */
export const ChatModelInfo = Schema.Struct({
  providerID: Schema.String,
  providerName: Schema.String,
  id: Schema.String,
  name: Schema.String,
  variants: Schema.Array(Schema.String),
  favorite: Schema.Boolean,
  recent: Schema.Boolean,
  preferredVariant: Schema.NullOr(Schema.String),
});

export interface ChatModelInfo extends Schema.Schema.Type<
  typeof ChatModelInfo
> {}

/** A file attached to a user message, with an inline data URL for images and small files. */
export const ChatAttachment = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  mime: Schema.String,
  dataUrl: Schema.optionalKey(Schema.String),
});

export interface ChatAttachment extends Schema.Schema.Type<
  typeof ChatAttachment
> {}

/** Whether a message sent while working steers the next model call or queues behind it. */
export const ChatDelivery = Schema.Literals(["steer", "queue"]);

export type ChatDelivery = Schema.Schema.Type<typeof ChatDelivery>;

export const ChatTextPart = Schema.Struct({
  kind: Schema.Literal("text"),
  id: Schema.String,
  text: Schema.String,
});

export interface ChatTextPart extends Schema.Schema.Type<typeof ChatTextPart> {}

export const ChatReasoningPart = Schema.Struct({
  kind: Schema.Literal("reasoning"),
  id: Schema.String,
  text: Schema.String,
  startedAt: Schema.optionalKey(Schema.Number),
  completedAt: Schema.optionalKey(Schema.Number),
});

export interface ChatReasoningPart extends Schema.Schema.Type<
  typeof ChatReasoningPart
> {}

export const ChatToolStatus = Schema.Literals([
  "streaming",
  "running",
  "completed",
  "error",
]);

export type ChatToolStatus = Schema.Schema.Type<typeof ChatToolStatus>;

export const ChatToolPart = Schema.Struct({
  kind: Schema.Literal("tool"),
  id: Schema.String,
  name: Schema.String,
  status: ChatToolStatus,
  summary: Schema.NullOr(Schema.String),
  input: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  startedAt: Schema.Number,
  completedAt: Schema.optionalKey(Schema.Number),
});

export interface ChatToolPart extends Schema.Schema.Type<typeof ChatToolPart> {}

export const ChatPart = Schema.Union([
  ChatTextPart,
  ChatReasoningPart,
  ChatToolPart,
]);

export type ChatPart = Schema.Schema.Type<typeof ChatPart>;

/**
 * One turn in the chat with the general agent. A user turn holds its text
 * part and any attached files; an assistant turn holds structured text,
 * reasoning and tool parts in order.
 */
export const ChatMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  parts: Schema.Array(ChatPart),
  files: Schema.optionalKey(Schema.Array(ChatAttachment)),
  /** When it was sent, in milliseconds. */
  time: Schema.Number,
});

export interface ChatMessage extends Schema.Schema.Type<typeof ChatMessage> {}

/** A known OpenCode project on the server's machine, for session filtering and launching. */
export const ChatProject = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  directory: Schema.String,
});

export interface ChatProject extends Schema.Schema.Type<typeof ChatProject> {}

/** What kind of agent backs a session in the merged Sessions list. */
export const ChatSessionKind = Schema.Literals([
  "opencode",
  "claude",
  "pi",
  "codex",
]);

export type ChatSessionKind = Schema.Schema.Type<typeof ChatSessionKind>;

/** One session (OpenCode session or pane agent in an hc terminal), for the merged Sessions list. */
export const ChatSessionSummary = Schema.Struct({
  id: Schema.String,
  /** The machine whose OpenCode or hc holds the session: its worker's name. */
  machine: Schema.String,
  /** Defaults to `"opencode"` when omitted; `"claude"`, `"pi"`, or `"codex"` for pane agents. */
  kind: Schema.optionalKey(ChatSessionKind),
  /** The hc terminal's address on its machine (such as `t7`) when backed by a pane agent. */
  pane: Schema.optionalKey(Schema.String),
  parentID: Schema.NullOr(Schema.String),
  /** Coordinator session that started this worker via a shared Upkeep task, or null. */
  workerOf: Schema.NullOr(Schema.String),
  /** ID of the Upkeep task linking this session to its coordinator, or null. */
  taskId: Schema.NullOr(Schema.String),
  /** Title of the Upkeep task linking this worker to its coordinator, or null. */
  taskTitle: Schema.NullOr(Schema.String),
  title: Schema.String,
  agent: Schema.NullOr(Schema.String),
  directory: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  projectID: Schema.NullOr(Schema.String),
  /** Short project or folder label, or null for a general session in home. */
  project: Schema.NullOr(Schema.String),
  /**
   * The GitHub repository, `owner/name`, its project is a checkout of, as its
   * machine reads it, or null when it isn't one or can't be read.
   */
  repo: Schema.NullOr(Schema.String),
  state: ChatSessionState,
  stateSince: Schema.Number,
  working: Schema.Boolean,
  archived: Schema.Boolean,
  isCoordinator: Schema.Boolean,
  model: Schema.optionalKey(ChatModelRef),
  modelName: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  costUsd: Schema.NullOr(Schema.Number),
  messageCount: Schema.NullOr(Schema.Number),
  context: SessionContext,
  /**
   * The latest check-in on its long turn, while that turn runs. One on a
   * session linked to a task goes into the task's summary instead.
   */
  checkIn: Schema.optionalKey(Schema.NullOr(CheckIn)),
});

export interface ChatSessionSummary extends Schema.Schema.Type<
  typeof ChatSessionSummary
> {}

/** Reachability of one machine in a Sessions list response. */
export const ChatMachineState = Schema.Struct({
  machine: Schema.String,
  online: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** Whether its OpenCode had more sessions than one list holds, so its share is only the newest. */
  capped: Schema.Boolean,
});

export interface ChatMachineState extends Schema.Schema.Type<
  typeof ChatMachineState
> {}

/** Merged sessions and per-machine reachability from `GET /api/chat/sessions`. */
export const ChatSessionsResponse = Schema.Struct({
  sessions: Schema.Array(ChatSessionSummary),
  machines: Schema.Array(ChatMachineState),
});

export interface ChatSessionsResponse extends Schema.Schema.Type<
  typeof ChatSessionsResponse
> {}

/** A session to act on, on its machine: the server's own when left out. */
export const ChatSessionRef = Schema.Struct({
  id: Schema.NonEmptyString,
  machine: Schema.optionalKey(Schema.String),
});

export interface ChatSessionRef extends Schema.Schema.Type<
  typeof ChatSessionRef
> {}

/**
 * What archiving sessions did: each session asked for once, on the machine
 * it was found on, as archived or failed with why.
 */
export const ChatArchived = Schema.Struct({
  archived: Schema.Array(
    Schema.Struct({ id: Schema.String, machine: Schema.String }),
  ),
  failed: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      machine: Schema.String,
      error: Schema.String,
    }),
  ),
});

export interface ChatArchived extends Schema.Schema.Type<typeof ChatArchived> {}

/** Parameters for starting a new self-contained project session or coordinator session. */
export const ChatSessionCreate = Schema.Struct({
  /** The machine it runs on, the server's own by default. */
  machine: Schema.optionalKey(Schema.String),
  /**
   * The machines its workers start on, in order: each new one starts on the
   * first that's online. Its own machine alone by default.
   */
  machines: Schema.optionalKey(Schema.Array(Schema.String)),
  title: Schema.optionalKey(Schema.String),
  directory: Schema.optionalKey(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
});

export interface ChatSessionCreate extends Schema.Schema.Type<
  typeof ChatSessionCreate
> {}

/**
 * Where a move stands: `moving` now, `waiting` for its target machine to come
 * back with the sessions held on the server, `landed` with only archiving the
 * originals left until their machine is back, or over: `done`, `failed` or
 * `cancelled`.
 */
export const SessionMoveState = Schema.Literals([
  "moving",
  "waiting",
  "landed",
  "done",
  "failed",
  "cancelled",
]);

export type SessionMoveState = typeof SessionMoveState.Type;

/** Whether a move is over, done, failed or cancelled. */
export const moveEnded = (state: SessionMoveState) =>
  state === "done" || state === "failed" || state === "cancelled";

/**
 * A session moving to another machine with everything under it: its workers
 * there, their subagents, and their checkouts' changes. `sessions` is the
 * whole tree, parents first, once it's known.
 */
export const SessionMove = Schema.Struct({
  id: Schema.String,
  session: Schema.String,
  title: Schema.String,
  from: Schema.String,
  to: Schema.String,
  state: SessionMoveState,
  sessions: Schema.Array(Schema.String),
  /** What it's doing or did, or why it failed or waits. */
  message: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
});

export interface SessionMove extends Schema.Schema.Type<typeof SessionMove> {}

/** The moves going on or ended in the last hour, and the machines a session can move to. */
export const SessionMoves = Schema.Struct({
  moves: Schema.Array(SessionMove),
  /** Machines with an OpenCode to move to, the server's own first. */
  targets: Schema.Array(Schema.String),
});

export interface SessionMoves extends Schema.Schema.Type<typeof SessionMoves> {}

/** A move that can't start or be cancelled, and why. */
export class MoveRefused extends Schema.TaggedError<MoveRefused>()(
  "MoveRefused",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

/**
 * The chat view: the active OpenCode session, or null before the first
 * message starts one, whether it's working, the latest messages oldest first,
 * open top-level sessions and known OpenCode projects on this machine.
 */
export const Chat = Schema.Struct({
  session: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      machine: Schema.String,
      kind: Schema.optionalKey(ChatSessionKind),
      pane: Schema.optionalKey(Schema.String),
      parentID: Schema.NullOr(Schema.String),
      workerOf: Schema.NullOr(Schema.String),
      taskId: Schema.NullOr(Schema.String),
      taskTitle: Schema.NullOr(Schema.String),
      title: Schema.String,
      agent: Schema.NullOr(Schema.String),
      directory: Schema.NullOr(Schema.String),
      branch: Schema.NullOr(Schema.String),
      projectID: Schema.NullOr(Schema.String),
      project: Schema.NullOr(Schema.String),
      state: ChatSessionState,
      stateSince: Schema.Number,
      archived: Schema.Boolean,
      isCoordinator: Schema.Boolean,
      model: Schema.optionalKey(ChatModelRef),
      modelName: Schema.NullOr(Schema.String),
      createdAt: Schema.Number,
      updatedAt: Schema.Number,
      costUsd: Schema.NullOr(Schema.Number),
      messageCount: Schema.NullOr(Schema.Number),
      context: SessionContext,
    }),
  ),
  working: Schema.Boolean,
  messages: Schema.Array(ChatMessage),
  sessions: Schema.Array(ChatSessionSummary),
  projects: Schema.Array(ChatProject),
});

export interface Chat extends Schema.Schema.Type<typeof Chat> {}

export const ChatDelta = Schema.TaggedStruct("Delta", {
  message: Schema.String,
  part: Schema.Number,
  text: Schema.String,
});

export const ChatEnded = Schema.TaggedStruct("Ended", {
  message: Schema.String,
  part: Schema.Number,
});

export const ChatReasoningDelta = Schema.TaggedStruct("ReasoningDelta", {
  message: Schema.String,
  part: Schema.Number,
  text: Schema.String,
});

export const ChatReasoningEnded = Schema.TaggedStruct("ReasoningEnded", {
  message: Schema.String,
  part: Schema.Number,
});

export const ChatToolUpdate = Schema.TaggedStruct("ToolUpdate", {
  message: Schema.String,
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  status: ChatToolStatus,
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  input: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  at: Schema.Number,
});

export const ChatWorking = Schema.TaggedStruct("Working", {
  working: Schema.Boolean,
});

export const ChatChanged = Schema.TaggedStruct("Changed", {});

/**
 * What happens in the chat as it happens: text deltas and endings, reasoning
 * deltas and endings, live tool state transitions, working state, and
 * full-refresh notices when a message is delivered or the stream connects.
 */
export const ChatEvent = Schema.Union([
  ChatDelta,
  ChatEnded,
  ChatReasoningDelta,
  ChatReasoningEnded,
  ChatToolUpdate,
  ChatWorking,
  ChatChanged,
]);

export type ChatEvent = Schema.Schema.Type<typeof ChatEvent>;

/**
 * A chat the events stream follows: a session on a machine, as the page names
 * it. An empty session is the machine's current coordinator session, and an
 * empty machine is the server's own.
 */
export const ChatTarget = Schema.Struct({
  session: Schema.String,
  machine: Schema.String,
});

export interface ChatTarget extends Schema.Schema.Type<typeof ChatTarget> {}

/**
 * One of the events stream's events, with the target it belongs to as the
 * page asked for it. Each target's first `Changed` says the stream now carries
 * it; a later one says it may have missed something and should read again.
 */
export const ChatStreamEvent = Schema.Struct({
  session: Schema.String,
  machine: Schema.String,
  event: ChatEvent,
});

export interface ChatStreamEvent extends Schema.Schema.Type<
  typeof ChatStreamEvent
> {}

export const ChatSendInput = Schema.Struct({
  machine: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
  text: Schema.String,
  files: Schema.optionalKey(Schema.Array(ChatAttachmentInput)),
  delivery: Schema.optionalKey(ChatDelivery),
}).check(
  Schema.makeFilter(({ text, files }) =>
    text.trim().length > 0 || (files !== undefined && files.length > 0)
      ? undefined
      : "A message needs text or an attachment",
  ),
);

export interface ChatSendInput extends Schema.Schema.Type<
  typeof ChatSendInput
> {}

export class ChatGroup extends HttpApiGroup.make("chat")
  .add(
    /**
     * The active session, its latest messages, open sessions, and known
     * projects. With `limit`, only the latest `limit` of each kind of a
     * session's messages, and no session details, sessions or projects: what a
     * preview shows.
     */
    HttpApiEndpoint.get("get", "/", {
      query: {
        session: Schema.optional(Schema.String),
        machine: Schema.optional(Schema.String),
        limit: Schema.optional(Schema.Int),
      },
      success: Chat,
      error: ChatUnavailable,
    }),
    /**
     * List sessions across every known machine (or one machine when `machine`
     * is given), including non-OpenCode agents in hc terminals and offline
     * machine states.
     */
    HttpApiEndpoint.get("sessions", "/sessions", {
      query: {
        machine: Schema.optional(Schema.String),
        project: Schema.optional(Schema.String),
        archived: Schema.optional(Schema.Literals(["true", "false"])),
        search: Schema.optional(Schema.String),
      },
      success: ChatSessionsResponse,
      error: ChatUnavailable,
    }),
    /** Start a new general or project-scoped session with a standard title. */
    HttpApiEndpoint.post("createSession", "/sessions", {
      payload: ChatSessionCreate,
      success: ChatSessionSummary,
      error: ChatUnavailable,
    }),
    /** Rename a coordinator session to a standard title. */
    HttpApiEndpoint.patch("renameSession", "/sessions/:id", {
      params: { id: Schema.String },
      query: { machine: Schema.optional(Schema.String) },
      payload: Schema.Struct({ title: Schema.NonEmptyString }),
      success: HttpApiSchema.NoContent,
      error: ChatUnavailable,
    }),
    /**
     * Archive sessions, each on its machine, so they leave the active
     * switcher; a session's subagents go with it. One that can't be archived
     * doesn't stop the rest: it comes back in `failed`, with why.
     */
    HttpApiEndpoint.post("archiveSessions", "/sessions/archive", {
      payload: Schema.Struct({
        sessions: Schema.Array(ChatSessionRef).check(Schema.isMinLength(1)),
      }),
      success: ChatArchived,
    }),
    /** The moves going on or just ended, and where a session can move to. */
    HttpApiEndpoint.get("moves", "/moves", { success: SessionMoves }),
    /**
     * Move a session and everything under it on its machine to another: it
     * stops a running turn, carries the checkouts' changes, and archives the
     * originals once the copy has taken the handoff. To a machine that's off,
     * it waits on the server until that machine is back. Without `from`, it
     * moves from the online machine the session is on.
     */
    HttpApiEndpoint.post("move", "/moves", {
      payload: Schema.Struct({
        session: Schema.String,
        from: Schema.optionalKey(Schema.String),
        to: Schema.String,
      }),
      success: SessionMove,
      error: MoveRefused,
    }),
    /** Move every session `from` used in the last day to `to`, each with what's under it. */
    HttpApiEndpoint.post("moveAll", "/moves/all", {
      payload: Schema.Struct({ from: Schema.String, to: Schema.String }),
      success: Schema.Array(SessionMove),
      error: MoveRefused,
    }),
    /** Cancel a move that's waiting for its machine, leaving the originals where they are. */
    HttpApiEndpoint.delete("cancelMove", "/moves/:id", {
      params: { id: Schema.String },
      success: SessionMove,
      error: MoveRefused,
    }),
    /** The chat models OpenCode's service offers, with their variants. */
    HttpApiEndpoint.get("models", "/models", {
      query: { machine: Schema.optional(Schema.String) },
      success: Schema.Array(ChatModelInfo),
      error: ChatUnavailable,
    }),
    /**
     * Send the general agent a message (with optional file attachments and
     * steer/queue delivery). Returns once queued; the reply streams through
     * `events`. The first message starts a session when there's none.
     */
    HttpApiEndpoint.post("send", "/messages", {
      payload: ChatSendInput,
      success: HttpApiSchema.NoContent,
      error: ChatUnavailable,
    }),
    /** Switch the model and variant the session uses from its next call on. */
    HttpApiEndpoint.post("setModel", "/model", {
      payload: Schema.Struct({
        machine: Schema.optionalKey(Schema.String),
        session: Schema.optionalKey(Schema.String),
        model: ChatModelRef,
      }),
      success: HttpApiSchema.NoContent,
      error: ChatUnavailable,
    }),
    /** Queue a compaction summary of the session's history. */
    HttpApiEndpoint.post("compact", "/compact", {
      payload: Schema.Struct({
        machine: Schema.optionalKey(Schema.String),
        session: Schema.optionalKey(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
      error: ChatUnavailable,
    }),
    /** Stop what the agent is doing in the session. */
    HttpApiEndpoint.post("stop", "/stop", {
      payload: Schema.Struct({
        machine: Schema.optionalKey(Schema.String),
        session: Schema.optionalKey(Schema.String),
      }),
      success: HttpApiSchema.NoContent,
      error: ChatUnavailable,
    }),
    /**
     * The events of every chat in `targets` as server-sent events, as they
     * happen, until the page goes, so a page needs one connection however many
     * chats it follows. It reconnects to OpenCode by itself.
     */
    HttpApiEndpoint.get("events", "/events", {
      query: {
        targets: Schema.fromJsonString(Schema.Array(ChatTarget)),
      },
      success: HttpApiSchema.StreamSse({
        data: ChatStreamEvent,
        keepAlive: "25 seconds",
      }),
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/chat")
  .annotateMerge(
    OpenApi.annotations({
      title: "Chat",
      description:
        "Talk to the general agent, an OpenCode session on the server's machine",
    }),
  ) {}

/** A GitHub label on a tracked repository's issue. */
export const TrackedIssueLabel = Schema.Struct({
  name: Schema.String,
  /** Six-character hex colour without `#`, as GitHub's GraphQL API returns it. */
  color: Schema.String,
});

export interface TrackedIssueLabel extends Schema.Schema.Type<
  typeof TrackedIssueLabel
> {}

/** An open coordinator task already linked to an issue. */
export const TrackedIssueTask = Schema.Struct({
  id: Schema.String,
  state: TaskState,
  title: Schema.String,
});

export interface TrackedIssueTask extends Schema.Schema.Type<
  typeof TrackedIssueTask
> {}

/** An open GitHub issue in a tracked repository, cross-referenced against open coordinator tasks. */
export const TrackedIssue = Schema.Struct({
  repo: RepoName,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  author: Schema.NullOr(Schema.String),
  labels: Schema.Array(TrackedIssueLabel),
  /** Last updated timestamp in milliseconds. */
  updatedAt: Schema.Finite,
  task: Schema.NullOr(TrackedIssueTask),
});

export interface TrackedIssue extends Schema.Schema.Type<typeof TrackedIssue> {}

/** Request to hand an open GitHub issue to the general agent. */
export const IssueLaunchInput = Schema.Struct({
  repo: RepoName,
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  ask: Schema.optionalKey(Schema.String),
  /** The chat session to prompt, and the machine it's on; the default coordinator when absent. */
  session: Schema.optionalKey(Schema.String),
  machine: Schema.optionalKey(Schema.String),
});

export interface IssueLaunchInput extends Schema.Schema.Type<
  typeof IssueLaunchInput
> {}

/** The task created for a launched issue and the coordinator session that received the prompt. */
export const IssueLaunched = Schema.Struct({
  task: Task,
  sessionId: Schema.NullOr(Schema.String),
});

export interface IssueLaunched extends Schema.Schema.Type<
  typeof IssueLaunched
> {}

export class IssuesGroup extends HttpApiGroup.make("issues")
  .add(
    /**
     * Open GitHub issues across tracked repositories, or narrowed to `repo`,
     * cached briefly unless `refresh=true`. `owner` narrows by repository
     * owner: absent is the viewer's own repositories, `*` every owner, else
     * that owner's.
     */
    HttpApiEndpoint.get("list", "/", {
      query: {
        repo: Schema.optional(Schema.String),
        owner: Schema.optional(Schema.String),
        refresh: Schema.optional(Schema.Literals(["true", "false"])),
      },
      success: Schema.Array(TrackedIssue),
      error: IssuesUnavailable,
    }),
    /** The GitHub login the issues' default owner filter uses, "" when not yet known. */
    HttpApiEndpoint.get("viewer", "/viewer", {
      success: Schema.Struct({ login: Schema.String }),
    }),
    /** Create a task for an issue and prompt the general agent to work on it. */
    HttpApiEndpoint.post("launch", "/launch", {
      payload: IssueLaunchInput,
      success: IssueLaunched,
      error: ChatUnavailable,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/issues")
  .annotateMerge(
    OpenApi.annotations({
      title: "Issues",
      description:
        "Open GitHub issues across tracked repositories, and handing one to the general agent",
    }),
  ) {}

/**
 * A Plannotator Inbox Upkeep is connected to as a linked machine, so it can
 * answer threads there for you. Its token stays on the server. `state` is how
 * its live line stands: `connecting`, `online`, `offline` while its door
 * can't be reached, or `revoked` once that Inbox forgot Upkeep.
 */
export const InboxPairing = Schema.Struct({
  /** The Inbox's own id, `ibx_…`. */
  id: Schema.String,
  /** The computer's name, as that Inbox gives it. */
  name: Schema.String,
  /** Its door's address on the tailnet, or null when it's reached on this machine. */
  door: Schema.NullOr(Schema.String),
  /** Whether it's the Inbox on the server's own machine, reached on loopback. */
  local: Schema.Boolean,
  /** The device id that Inbox gave Upkeep. */
  device: Schema.String,
  createdAt: Schema.Number,
  state: Schema.Literals(["connecting", "online", "offline", "revoked"]),
  /** Where its window is published, for links to its threads, when known. */
  window: Schema.NullOr(Schema.String),
});

export interface InboxPairing extends Schema.Schema.Type<typeof InboxPairing> {}

/**
 * The Inbox list's sections that need the person, in the Inbox's own order:
 * Stopped on you, Holding up work, Waiting on you and New. Sent and Quiet are
 * left out; Quiet holds hundreds of threads, archived ones too, and a thread
 * whose last word is an agent's sits there once nothing is asked.
 */
export const inboxSectionsNeedingYou = [
  "stopped",
  "holding",
  "waiting",
  "new",
] as const;

/** One thread in a connected Inbox's list, as Upkeep reads it. */
export const InboxThread = Schema.Struct({
  id: Schema.String,
  subject: Schema.String,
  project: Schema.NullOr(Schema.String),
  /** The list section it's in: `stopped`, `holding`, `waiting` or `new`. */
  section: Schema.String,
  unread: Schema.Boolean,
  preview: Schema.NullOr(Schema.String),
  /** When its last message came, in milliseconds. */
  lastAt: Schema.Number,
});

export interface InboxThread extends Schema.Schema.Type<typeof InboxThread> {}

/** A connected Inbox's threads, by the sections its own list has. */
export const InboxThreads = Schema.Struct({
  sections: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      threads: Schema.Array(InboxThread),
    }),
  ),
});

export interface InboxThreads extends Schema.Schema.Type<typeof InboxThreads> {}

/** What the general agent can do in the Inbox through `plannotator inbox call`. */
export const InboxAgentAction = Schema.Literals([
  "read_thread",
  "search",
  "send_message",
]);

export const InboxQuickAnswer = Schema.Struct({
  thread: Schema.NonEmptyString,
  messageId: Schema.optionalKey(Schema.String),
  questionKey: Schema.optionalKey(Schema.String),
  choice: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
});

export interface InboxQuickAnswer extends Schema.Schema.Type<
  typeof InboxQuickAnswer
> {}

/** A one-time pairing code and the link carrying it in its fragment. */
export const PairingCode = Schema.Struct({
  code: Schema.String,
  link: Schema.String,
  expires: Schema.String,
});

export interface PairingCode extends Schema.Schema.Type<typeof PairingCode> {}

export const PairingRedeem = Schema.Struct({
  code: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.String),
});

export interface PairingRedeem extends Schema.Schema.Type<
  typeof PairingRedeem
> {}

export const PairingRedeemed = Schema.Struct({
  token: Schema.String,
  name: Schema.String,
  service: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
  }),
});

export interface PairingRedeemed extends Schema.Schema.Type<
  typeof PairingRedeemed
> {}

/** A pairing code that is wrong, used or expired. */
export class PairingRefused extends Schema.TaggedError<PairingRefused>()(
  "PairingRefused",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

const inboxPairingParams = { id: Schema.String };

/** A write through a connected Inbox's door, passed on as it is. */
const inboxWrite = <const Name extends string, const Path extends `/${string}`>(
  name: Name,
  path: Path,
) =>
  HttpApiEndpoint.post(name, path, {
    params: { id: Schema.String, target: Schema.String },
    payload: Schema.JsonObject,
    success: Schema.Json,
    error: [InboxPairingNotFound, InboxUnavailable, InboxRefused],
  });

export class InboxGroup extends HttpApiGroup.make("inbox")
  .add(
    /** The Inboxes Upkeep is connected to. */
    HttpApiEndpoint.get("pairings", "/pairings", {
      success: Schema.Array(InboxPairing),
    }),
    /**
     * Connect to an Inbox with the link `plannotator inbox link --offer`
     * prints on its machine. Connecting to one already connected replaces it.
     */
    HttpApiEndpoint.post("pair", "/pairings", {
      payload: Schema.Struct({ link: Schema.NonEmptyString }),
      success: InboxPairing,
      error: [InboxLinkInvalid, InboxUnavailable, InboxRefused],
    }),
    /**
     * Unlink from an Inbox: it's told to forget Upkeep, then Upkeep forgets
     * it. `told` is false when its door couldn't be reached; it's forgotten
     * here all the same.
     */
    HttpApiEndpoint.delete("unpair", "/pairings/:id", {
      params: inboxPairingParams,
      success: Schema.Struct({ told: Schema.Boolean }),
      error: InboxPairingNotFound,
    }),
    /**
     * A connected Inbox's threads, as its own list has them. An Inbox that
     * isn't online, by its pairing's `state`, answers unavailable at once.
     */
    HttpApiEndpoint.get("threads", "/pairings/:id/threads", {
      params: inboxPairingParams,
      success: InboxThreads,
      error: [InboxPairingNotFound, InboxUnavailable, InboxRefused],
    }),
    /** One thread of a connected Inbox, as its door answers it. */
    HttpApiEndpoint.get("thread", "/pairings/:id/threads/:target", {
      params: { id: Schema.String, target: Schema.String },
      success: Schema.Json,
      error: [InboxPairingNotFound, InboxUnavailable, InboxRefused],
    }),
    /**
     * Mark a thread seen, pick answers on a message's questions, reply to a
     * message or archive its thread, as you. Bodies are the door's own; an
     * `idempotency_key` is added when there's none.
     */
    inboxWrite("seen", "/pairings/:id/threads/:target/seen"),
    inboxWrite("picks", "/pairings/:id/messages/:target/picks"),
    inboxWrite("reply", "/pairings/:id/messages/:target/reply"),
    inboxWrite("resolve", "/pairings/:id/messages/:target/resolve"),
    /**
     * Answer an Inbox thread's open question or send a plain reply in one
     * call, for notification quick-answer actions.
     */
    HttpApiEndpoint.post("quickAnswer", "/pairings/:id/quick-answer", {
      params: inboxPairingParams,
      payload: InboxQuickAnswer,
      success: Schema.Json,
      error: [InboxPairingNotFound, InboxUnavailable, InboxRefused],
    }),
    /**
     * Run one of the Inbox's agent tools on the server's machine as the
     * general agent: read threads, search every project and linked machine
     * (`all_projects` is on unless it's given), or send a message.
     */
    HttpApiEndpoint.post("agent", "/agent/:action", {
      params: { action: InboxAgentAction },
      payload: Schema.JsonObject,
      success: Schema.Json,
      error: [InboxUnavailable, InboxRefused],
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/inbox")
  .annotateMerge(
    OpenApi.annotations({
      title: "Inbox",
      description:
        "Plannotator Inboxes Upkeep is connected to, and the general agent's Inbox tools on the server's machine",
    }),
  ) {}

export class SourcesGroup extends HttpApiGroup.make("sources")
  .add(
    /** What the `sources` job last saw of every source, by repository. */
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(SourceState),
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/sources")
  .annotateMerge(
    OpenApi.annotations({
      title: "Sources",
      description:
        "The specs, design systems and docs each repository follows, as the sources job last saw them",
    }),
  ) {}

export class ProposalsGroup extends HttpApiGroup.make("proposals")
  .add(
    /** Every proposal still waiting or put off, then the latest 100 decided. */
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(Proposal),
    }),
    /**
     * Answer a waiting proposal: approve starts it in Upkeep, which builds it
     * or lands its patch; local records it for you to build; revise has an
     * agent rewrite it with your note; drop and later end it or put it off,
     * and every answer but revise goes into the wiki's decisions.
     */
    HttpApiEndpoint.post("answer", "/:id/answer", {
      params: { id: Schema.String },
      payload: ProposalAnswer,
      success: Proposal,
      error: ProposalNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/proposals")
  .annotateMerge(
    OpenApi.annotations({
      title: "Proposals",
      description:
        "What source reviews propose each repository should change, waiting for your answer",
    }),
  ) {}

export class WikiGroup extends HttpApiGroup.make("wiki")
  .add(
    /** The latest 200 entries, newest first, with how each went. */
    HttpApiEndpoint.get("entries", "/entries", {
      success: Schema.Array(WikiEntry),
    }),
    /** Send an entry for the wiki, which queues a `wiki` run to file it. */
    HttpApiEndpoint.post("add", "/entries", {
      payload: WikiEntryInput,
      success: WikiEntry,
    }),
    /**
     * Send several entries for the wiki as a group, which one `wiki` run
     * files together, beside each other.
     */
    HttpApiEndpoint.post("addMany", "/entries/many", {
      payload: Schema.Array(WikiEntryInput).pipe(
        Schema.check(Schema.isMinLength(1)),
        Schema.check(Schema.isMaxLength(maxWikiEntries)),
      ),
      success: Schema.Array(WikiEntry),
    }),
    /** Every page of the wiki, as the `wiki` job last read it. */
    HttpApiEndpoint.get("pages", "/pages", {
      success: Schema.Array(WikiPage),
    }),
    /**
     * The pages matching every word of `q`, best first, each with the words
     * around its match. With `meaning`, the pages closest to what `q` means,
     * through QMD, when the server has it.
     */
    HttpApiEndpoint.get("search", "/search", {
      query: {
        q: Schema.String,
        meaning: Schema.optional(Schema.Literals(["true", "false"])),
      },
      success: Schema.Array(WikiHit),
      error: MeaningUnavailable,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/wiki")
  .annotateMerge(
    OpenApi.annotations({
      title: "Wiki",
      description:
        "What agents and you learned from outside sources, filed into the wiki by the wiki job",
    }),
  ) {}

export class ShepherdGroup extends HttpApiGroup.make("shepherd")
  .add(
    /** Every pull request Shepherd looks after, and the repositories' settings. */
    HttpApiEndpoint.get("get", "/", { success: Shepherd }),
    HttpApiEndpoint.post("add", "/prs", {
      payload: ShepherdAdd,
      success: ShepherdPr,
    }),
    /** Stop looking after a pull request, deleting what's kept of it. */
    HttpApiEndpoint.delete("remove", "/prs/:id", {
      params: shepherdPr,
      success: HttpApiSchema.NoContent,
      error: ShepherdPrNotFound,
    }),
    /**
     * Give a pull request its own setting, or null to take its repository's.
     * Either answers someone else's pull request waiting for one.
     */
    HttpApiEndpoint.put("level", "/prs/:id/setting", {
      params: shepherdPr,
      payload: Schema.Struct({ setting: Schema.NullOr(ShepherdSetting) }),
      success: ShepherdPr,
      error: ShepherdPrNotFound,
    }),
    /** What Shepherd noticed on a pull request, newest first. */
    HttpApiEndpoint.get("events", "/prs/:id/events", {
      params: shepherdPr,
      success: Schema.Array(ShepherdEvent),
      error: ShepherdPrNotFound,
    }),
    /** The fixes made on a pull request, newest first. */
    HttpApiEndpoint.get("fixes", "/prs/:id/fixes", {
      params: shepherdPr,
      success: Schema.Array(ShepherdFix),
      error: ShepherdPrNotFound,
    }),
    /** Stop fixing a pull request until it's resumed. */
    HttpApiEndpoint.post("stop", "/prs/:id/stop", {
      params: shepherdPr,
      payload: Schema.Struct({ reason: Schema.optionalKey(Schema.String) }),
      success: ShepherdPr,
      error: ShepherdPrNotFound,
    }),
    HttpApiEndpoint.post("resume", "/prs/:id/resume", {
      params: shepherdPr,
      success: ShepherdPr,
      error: ShepherdPrNotFound,
    }),
    /**
     * Stop every layer of a pull request's stack for a session about to
     * work on it, until a push from that session lets go.
     */
    HttpApiEndpoint.post("hold", "/prs/:id/hold", {
      params: shepherdPr,
      payload: ShepherdHolder,
      success: ShepherdHeld,
      error: ShepherdPrNotFound,
    }),
    /** Resume everything a session holds, and nothing else. */
    HttpApiEndpoint.post("release", "/holds/release", {
      payload: ShepherdHolder,
      success: Schema.Array(ShepherdPr),
    }),
    /**
     * Answer a held fix: Approve has its worker push it, Send back gives the
     * next fix your note, and Drop lets it go.
     */
    HttpApiEndpoint.post("answer", "/fixes/:run/answer", {
      params: { run: Schema.String },
      payload: ShepherdFixAnswer,
      success: ShepherdFix,
      error: ShepherdFixNotFound,
    }),
    /** A pull request's own hours, or null to take its repository's. */
    HttpApiEndpoint.put("hours", "/prs/:id/hours", {
      params: shepherdPr,
      payload: Schema.Struct({ hours: Schema.NullOr(ShepherdHours) }),
      success: ShepherdPr,
      error: ShepherdPrNotFound,
    }),
    /** A repository's hours, or null for where its work sites put it. */
    HttpApiEndpoint.put("repoHours", "/repos/:owner/:name/hours", {
      params: { owner: Schema.String, name: Schema.String },
      payload: Schema.Struct({ hours: Schema.NullOr(ShepherdHours) }),
      success: ShepherdRepo,
    }),
    /** Pause all of Shepherd, or carry on. */
    HttpApiEndpoint.put("pause", "/paused", {
      payload: Schema.Struct({ paused: Schema.Boolean }),
      success: Schema.Struct({ paused: Schema.Boolean }),
    }),
    /** Set a repository's setting, or null for the one it starts on. */
    HttpApiEndpoint.put("repo", "/repos/:owner/:name", {
      params: { owner: Schema.String, name: Schema.String },
      payload: Schema.Struct({ setting: Schema.NullOr(ShepherdSetting) }),
      success: ShepherdRepo,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/shepherd")
  .annotateMerge(
    OpenApi.annotations({
      title: "Shepherd",
      description:
        "The pull requests Shepherd looks after once you push, and how much it does on each without asking",
    }),
  ) {}

export class LinksGroup extends HttpApiGroup.make("links")
  .add(
    /**
     * Whether a page can be shown inside the dashboard: false when it sends
     * `X-Frame-Options` or a `frame-ancestors` that keeps other sites out.
     * A page the server can't reach is reported frameable, since the browser
     * may still reach it.
     */
    HttpApiEndpoint.get("framing", "/framing", {
      query: { url: Schema.String },
      success: Schema.Struct({ frameable: Schema.Boolean }),
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/links")
  .annotateMerge(
    OpenApi.annotations({
      title: "Links",
      description: "What the dashboard needs to know to open a link in a tab",
    }),
  ) {}

export class ThemeGroup extends HttpApiGroup.make("theme")
  .add(
    /** The Omarchy theme a desktop worker last sent, for the dashboard to offer. */
    HttpApiEndpoint.get("get", "/", { success: DesktopTheme }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/theme")
  .annotateMerge(
    OpenApi.annotations({
      title: "Theme",
      description:
        "The desktop's Omarchy theme, which the dashboard can follow",
    }),
  ) {}

export class SettingsGroup extends HttpApiGroup.make("settings")
  .add(
    /** The chat display settings, every key at its default until changed. */
    HttpApiEndpoint.get("get", "/", { success: ChatSettings }),
    /** Replace the chat display settings, for every device to follow. */
    HttpApiEndpoint.put("put", "/", {
      payload: ChatSettings,
      success: ChatSettings,
    }),
    /** One device's notification settings, by its push client id, every kind at its default until changed. */
    HttpApiEndpoint.get("notifications", "/notifications/:client", {
      params: { client: Schema.String },
      success: NotificationSettings,
    }),
    /** Replace one device's notification settings. */
    HttpApiEndpoint.put("putNotifications", "/notifications/:client", {
      params: { client: Schema.String },
      payload: NotificationSettings,
      success: NotificationSettings,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/settings")
  .annotateMerge(
    OpenApi.annotations({
      title: "Settings",
      description:
        "How the dashboard's chat shows the agent's work, and what each device is notified about",
    }),
  ) {}

export class TokensGroup extends HttpApiGroup.make("tokens")
  .add(
    HttpApiEndpoint.get("list", "/:scope", {
      params: { scope: TokenScope },
      success: Schema.Array(Token),
    }),
    HttpApiEndpoint.post("add", "/:scope", {
      params: { scope: TokenScope },
      payload: Schema.Struct({ name: TokenName }),
      success: Schema.Struct({
        /** The new token, which is never shown again. */
        token: Schema.String,
      }),
      error: TokenExists,
    }),
    HttpApiEndpoint.delete("remove", "/:scope/:name", {
      params: { scope: TokenScope, name: Schema.String },
      success: HttpApiSchema.NoContent,
      error: TokenNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/tokens")
  .annotateMerge(
    OpenApi.annotations({
      title: "Tokens",
      description: "Add, list and revoke the tokens admins and workers use",
    }),
  ) {}

export class PairingGroup extends HttpApiGroup.make("pairing")
  .add(
    /** Issue a one-time pairing code and link for the Android app. */
    HttpApiEndpoint.post("code", "/code", {
      success: PairingCode,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/pairing")
  .annotateMerge(
    OpenApi.annotations({
      title: "Pairing",
      description: "Issue one-time pairing codes for phones and other devices",
    }),
  ) {}

/** Unauthenticated redemption of a one-time pairing code for an admin token. */
export class PairingRedeemGroup extends HttpApiGroup.make("pairingRedeem")
  .add(
    HttpApiEndpoint.post("redeem", "/redeem", {
      payload: PairingRedeem,
      success: PairingRedeemed,
      error: PairingRefused,
    }),
  )
  .prefix("/api/pairing") {}

const backupName = { name: Schema.String };

const backupStream = HttpApiSchema.WithHeaders(
  HttpApiSchema.StreamUint8Array({ contentType: "application/octet-stream" }),
  { "content-disposition": Schema.String },
);

/**
 * Backups of the store, kept in the backups folder beside it, and restored
 * from there or from an upload. A restore restarts the server in its own
 * process, which swaps the backup in before it opens the store.
 */
export class BackupsGroup extends HttpApiGroup.make("backups")
  .add(
    /** The kept backups, newest first. */
    HttpApiEndpoint.get("list", "/", { success: Schema.Array(BackupFile) }),
    /** Make a backup of the store while the server runs. */
    HttpApiEndpoint.post("create", "/", {
      success: BackupFile,
      error: BackupError,
    }),
    /** A kept backup, as a file to save. */
    HttpApiEndpoint.get("file", "/files/:name", {
      params: backupName,
      success: backupStream,
      error: UnknownBackup,
    }),
    /**
     * A one-time path, under the server's address, that downloads a kept
     * backup without a token, for 5 minutes, so a browser can save it.
     */
    HttpApiEndpoint.post("link", "/files/:name/link", {
      params: backupName,
      success: Schema.Struct({ path: Schema.String }),
      error: UnknownBackup,
    }),
    HttpApiEndpoint.delete("remove", "/files/:name", {
      params: backupName,
      success: HttpApiSchema.NoContent,
      error: UnknownBackup,
    }),
    /** Restore a kept backup; the server restarts once it's checked. */
    HttpApiEndpoint.post("restore", "/files/:name/restore", {
      params: backupName,
      success: HttpApiSchema.NoContent,
      error: [UnknownBackup, BackupError],
    }),
    /**
     * Restore the backup this request carries, keeping it with the others;
     * the server restarts once it's checked.
     */
    HttpApiEndpoint.post("upload", "/restore", {
      payload: HttpApiSchema.StreamUint8Array(),
      success: HttpApiSchema.NoContent,
      error: BackupError,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/backups")
  .annotateMerge(
    OpenApi.annotations({
      title: "Backups",
      description: "Back up the server's store, and restore it",
    }),
  ) {}

/** The one-time downloads `backups.link` gives, which need no token. */
export class BackupDownloadsGroup extends HttpApiGroup.make("backupDownloads")
  .add(
    HttpApiEndpoint.get("download", "/:code", {
      params: { code: Schema.String },
      success: backupStream,
      error: UnknownBackup,
    }),
  )
  .prefix("/api/backups/download") {}

export class SystemGroup extends HttpApiGroup.make("system").add(
  HttpApiEndpoint.get("health", "/api/health", {
    success: HttpApiSchema.NoContent,
  }),
  /**
   * The server's version, and since when it has run it, which the dashboard's
   * version drawer shows.
   */
  HttpApiEndpoint.get("version", "/api/version", {
    success: Schema.Struct({ version: Schema.String, since: Schema.Finite }),
  }),
) {}

/** Which machines' workers are connected to the server right now. */
export const MachinesOnline = Schema.Struct({
  /** The server's own machine. */
  local: Schema.String,
  /** Every machine reachable now, the server's own first. */
  online: Schema.Array(Schema.String),
});

export interface MachinesOnline extends Schema.Schema.Type<
  typeof MachinesOnline
> {}

/**
 * Your machines as the coordinator's tools see them: which are online, so a
 * worker starts on the first one in its session's order that is, and the
 * headless workers each runs, asked through its channel.
 */
export class MachinesGroup extends HttpApiGroup.make("machines")
  .add(
    HttpApiEndpoint.get("online", "/", { success: MachinesOnline }),
    /** Start, read, prompt or stop a headless worker on a machine. */
    HttpApiEndpoint.post("workers", "/:machine/workers/:op", {
      params: machineCallParams,
      payload: MachineCall,
      success: MachineCall,
      error: MachineUnavailable,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/machines")
  .annotateMerge(
    OpenApi.annotations({
      title: "Machines",
      description:
        "Which machines are online, and the headless workers each runs for a coordinator",
    }),
  ) {}

/** A report export: a text file under its own name, in the given content type. */
const reportDownload = (contentType: string) =>
  HttpApiSchema.WithHeaders(
    Schema.String.pipe(HttpApiSchema.asText({ contentType })),
    { "content-disposition": Schema.String },
  );

export class ReportsGroup extends HttpApiGroup.make("reports")
  .add(
    /** Every configured report with its latest run summary and active run state. */
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(ReportOverview),
    }),
    /** One report's definition, selected entry (latest by default) and run history. */
    HttpApiEndpoint.get("get", "/:id", {
      params: { id: ReportId },
      query: { entry: Schema.optionalKey(Schema.String) },
      success: ReportDetail,
      error: ReportNotFound,
    }),
    /** Create a new report configuration in Upkeep. */
    HttpApiEndpoint.post("create", "/", {
      payload: ReportCreate,
      success: ReportDefinition,
      error: [ReportExists, ReportInvalid],
    }),
    /** Edit an existing report configuration. */
    HttpApiEndpoint.patch("update", "/:id", {
      params: { id: ReportId },
      payload: ReportUpdate,
      success: ReportDefinition,
      error: [ReportNotFound, ReportInvalid],
    }),
    /** Delete a report configuration and its saved run history. */
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: ReportId },
      success: HttpApiSchema.NoContent,
      error: ReportNotFound,
    }),
    /** Queue a manual run of a report now. */
    HttpApiEndpoint.post("run", "/:id/run", {
      params: { id: ReportId },
      success: Run,
      error: ReportNotFound,
    }),
    /**
     * A report entry (the latest by default) as one standalone Groundwork
     * HTML page, to save as `<id>-<date>.html`.
     */
    HttpApiEndpoint.get("exportHtml", "/:id/export/html", {
      params: { id: ReportId },
      query: { entry: Schema.optionalKey(Schema.String) },
      success: reportDownload("text/html; charset=utf-8"),
      error: ReportNotFound,
    }),
    /** A report entry (the latest by default) as Markdown, to save as `<id>-<date>.md`. */
    HttpApiEndpoint.get("exportMarkdown", "/:id/export/markdown", {
      params: { id: ReportId },
      query: { entry: Schema.optionalKey(Schema.String) },
      success: reportDownload("text/markdown; charset=utf-8"),
      error: ReportNotFound,
    }),
  )
  .middleware(AdminAuthorization)
  .prefix("/api/reports")
  .annotateMerge(
    OpenApi.annotations({
      title: "Reports",
      description:
        "Configured structured and agent reports, their schedules, saved runs and manual triggers",
    }),
  ) {}

/** The Upkeep server's HTTP API. */
export class Api extends HttpApi.make("upkeep")
  .add(MachinesGroup)
  .add(JobsGroup)
  .add(RunsGroup)
  .add(ActivityGroup)
  .add(TimelineGroup)
  .add(StatusGroup)
  .add(AttentionGroup)
  .add(CatchUpGroup)
  .add(ReportsGroup)
  .add(WorkGroup)
  .add(ReposGroup)
  .add(SkillsGroup)
  .add(ReleasesGroup)
  .add(ShepherdGroup)
  .add(NotesGroup)
  .add(TasksGroup)
  .add(ChatGroup)
  .add(IssuesGroup)
  .add(InboxGroup)
  .add(WikiGroup)
  .add(ProposalsGroup)
  .add(SourcesGroup)
  .add(LinksGroup)
  .add(ThemeGroup)
  .add(SettingsGroup)
  .add(TokensGroup)
  .add(PairingGroup)
  .add(PairingRedeemGroup)
  .add(BackupsGroup)
  .add(BackupDownloadsGroup)
  .add(SystemGroup)
  .annotateMerge(OpenApi.annotations({ title: "Upkeep" })) {}
