/**
 * The Sessions service over the store: `layerSql`, the one implementation. It
 * owns the `sessions`, `sessions_search`, `session_starts`, `session_says`,
 * `session_wakes` and `session_queued` tables and an in-process `PubSub` of every session as
 * it's written, after its transaction commits, which Live and the dashboard's
 * rail apply. Transcripts stay on the session's machine: everything that
 * reaches a session goes through the worker channel, with a key where a
 * repeat must change nothing.
 *
 * Writes that must not interleave run in a transaction that touches only
 * these tables; what other services do (owners, briefs, held items, log
 * rows) happens around it, never inside.
 *
 * It also fills the other end of `CoordinatorHooks` (wake a coordinator's
 * current session, start a fresh one), listens to `Held.changes` for answers
 * that wake a session, delivers wakes stored for a machine that was away
 * once it's back, and every minute looks for stalled sessions (`stuck.ts`),
 * waking the owning coordinator once for each. A worker going idle tells its
 * coordinator its last message and whether the turn ended with a report, is
 * waiting on something it started or stopped partway; a second idle in a row
 * that stopped is held as a `failure`, and a waiting one only wakes it when
 * it asks something. Finished sessions end themselves: a run's when it
 * finishes (and, at startup and every minute, by a sweep over every idle
 * session for what that missed), a
 * worker's when its work is done, a reviewer's or researcher's once a turn
 * ends with its report. A worker idle across a restart, on work in progress,
 * is told once to carry on 30 minutes after it, and flagged to its
 * coordinator if it stops again with no report.
 *
 * A turn that fails on its model's provider is sorted (`failover.ts`): a
 * limit cools the model down until its reset and moves the session to the
 * next model in its list, too much context is compacted and then moved to a
 * bigger window, a model that isn't signed in moves to another provider's and
 * its computer skips that provider for a while (`signedOut.ts`), a provider
 * error is retried once and then moved, and
 * anything else changes nothing. Starts and fresh sessions skip cooled-down
 * models and those too small for what they carry, and each move is a Log row
 * and the session's `moved`. `model_cooldowns` is its table too.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import { formatWakeAskedBy } from "@upkeep/api/held/asked-by";
import {
  type Coordinator,
  CoordinatorNotFound,
  machinesCoordinator,
  type CannotSleep,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import {
  checkpointDue,
  type Finished,
} from "@upkeep/api/coordinators/checkpoint";
import * as Held from "@upkeep/api/held/Service";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import { fenced } from "@upkeep/api/held/permission-format";
import { Asking } from "../held/Asking.ts";
import { stoppedSubject } from "../held/stopped.ts";
import {
  AutomationId,
  CoordinatorId,
  HeldId,
  MachineId,
  RunId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import type { Models, Profiles } from "@upkeep/api/infra/Schema";
import { defaultLeftLimits } from "@upkeep/api/infra/Schema";
import { modelsFor, positionOf } from "@upkeep/api/infra/models";
import * as Log from "@upkeep/api/log/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import type {
  Machine,
  MachineHold,
  PlaceRequest,
} from "@upkeep/api/machines/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import { RunChange } from "@upkeep/api/runs/Schema";
import { parkSubjectCause, pushNowAutomation } from "@upkeep/api/runs/heal";
import {
  type Catalog,
  type CatalogSource,
  CommandFailed,
  type Failed,
  type NudgeFailed,
  type ScriptStuck,
  type Fresh,
  type FollowSession,
  MessageNotFound,
  type ReadMessage,
  type AfterNotFound,
  type Link,
  LinkFailed,
  type ModelSource,
  Moved,
  NoRunner,
  type Observed,
  type Owner,
  Profile,
  profileOf,
  type ReadTranscript,
  type MessageMedia,
  type RecordedMedia,
  type RecordMedia,
  type Role,
  Runner,
  type Rename,
  RunCommand,
  type TypedCommand,
  type Focus,
  FocusFailed,
  isScratch,
  type Say,
  Session,
  SessionEnded,
  type SessionFilter,
  SessionNotFound,
  SkillsRefused,
  type SessionRef,
  type SetModel,
  type SubagentModels,
  type Started,
  type Need,
  StartSpec,
  Stopped,
  TakesNoMessages,
  type Ended,
  type EndSession,
  type LeftAnswer,
  type LeftOvers,
  type LeftReport,
  LeftNotStopped,
  StopLeft,
  type LeftRunning,
  UserUnanswered,
  type TranscriptMessage,
  type Wake,
  WorkerOutdated,
  waitingStart,
} from "@upkeep/api/sessions/Schema";
import { NotDelivered } from "@upkeep/api/requests/Schema";
import { Service } from "@upkeep/api/sessions/Service";
import { chatOf, forChat, skillsRefusal } from "@upkeep/api/sessions/catalog";
import { startedElsewhereText } from "@upkeep/api/sessions/placed";
import { whoEnded } from "@upkeep/api/sessions/ended";
import { pictureTypes, type RequestFile, videoTypes } from "@upkeep/api/files";
import { uploadThread, userThread } from "../requests/thread.ts";
import { movedText, whenText } from "@upkeep/api/sessions/moved";
import type { SearchQuery } from "@upkeep/api/search";
import * as Work from "@upkeep/api/work/Service";
import { WorkNotFound } from "@upkeep/api/work/Schema";
import {
  Context,
  Clock,
  Data,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Queue,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { RpcClientError } from "effect/rpc";
import { SqlClient } from "effect/sql";
import {
  CoordinatorHooks,
  type Sleep,
  type SleepOutcome,
} from "../coordinators/Hooks.ts";
import { Channel, type WorkerClient } from "../machines/Channel.ts";
import { canTakeWork } from "../machines/load.ts";
import { mayTake, place } from "../machines/place.ts";
import { placedAs, whyNot } from "./runAgent.ts";
import * as SignedOut from "./signedOut.ts";
import { userWords } from "./userWords.ts";
import { Files } from "../requests/Files.ts";
import { deferredFixSubject } from "../runs/Sql.ts";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import {
  capacityOf,
  choose,
  classify,
  cooldownUntil,
  defaultCooldown,
  estimateTokens,
  type Kind,
  type Limits,
  modelOf,
  providerOf,
  refOf,
  refusedOf,
  unknownProfile,
} from "./failover.ts";
import {
  chooseOwner,
  general,
  type OwnerFacts,
  type OwnerRequest,
  type Refusal,
} from "./owner.ts";
import { handOverList } from "../moves/plan.ts";
import { Snapshots } from "../moves/Snapshots.ts";
import { ListChanges } from "./ListChanges.ts";
import { type Placement, Relocation } from "./Relocation.ts";
import { lacksMethod } from "./outdated.ts";
import { linkedWhy } from "./linked.ts";
import {
  activityOf,
  asksYou,
  backgroundFor,
  backgroundIn,
  checkStuckEvery,
  endingOf,
  idleText,
  runningStuckAfter,
  scriptAgainWithin,
  scriptStuckText,
  scriptStuckParentText,
  stallOf,
  stuckText,
  isBackgroundResult,
  readsAsReport,
  turnDue,
} from "./stuck.ts";
import { folderTitle, unownedSummary, unownedTitle } from "./unowned.ts";
import { workerNotes } from "./workerNotes.ts";

interface Row {
  readonly id: string;
  readonly title: string;
  readonly role: string;
  readonly owner: string;
  readonly owner_coordinator: string;
  readonly owner_work: string | null;
  readonly owner_run: string | null;
  readonly parent: string | null;
  readonly why: string;
  readonly until: string | null;
  readonly profile: string;
  readonly machine: string;
  readonly runner: string;
  readonly directory: string;
  readonly state: string;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly ended: string | null;
  readonly replaces: string | null;
  readonly compacted_at: string | null;
  readonly activity: string | null;
  readonly context_pct: number | null;
  readonly state_at: string | null;
  readonly models: string | null;
  readonly position: number | null;
  readonly moved: string | null;
  readonly stopped: string | null;
  readonly queued: number | null;
  readonly wished: string | null;
  readonly switching: string | null;
  readonly picked: number | null;
  readonly follow: number | null;
  readonly model_at: string | null;
}

interface QueuedRow {
  readonly session: string;
  readonly spec: string;
  readonly files: string | null;
  readonly attempt_key: string | null;
  readonly attempt_machine: string | null;
  readonly machines: string | null;
}

/** `start`'s answer: the session, with a hint only when there's one. */
const hinted = (session: Session, hint: string | undefined): Started =>
  hint === undefined ? session : Object.assign({}, session, { hint });

const SpecJson = Schema.fromJsonString(StartSpec);
const encodeSpec = Schema.encodeSync(SpecJson);
const decodeSpec = Schema.decodeUnknownSync(SpecJson);

/** What a waiting start says it's waiting for. */
const waitingForRoom = "Waiting for a machine with room";

/** How a machine at or past its limit on agents reads after its name. */
const limitWords = (machine: Machine, count: number) => {
  const limit = machine.placement.agents ?? count;

  return `has ${count} ${count === 1 ? "agent" : "agents"} at work, ${count > limit ? `over its limit of ${limit}` : "its limit"}`;
};

const heldBy: Record<MachineHold, string> = {
  battery: "on battery",
  fullscreen: "a full-screen app is up",
  disk: "its disk is nearly full",
  stale: "it stopped reporting its load",
};

/** What's against a machine taking this start now, as it reads after its name. */
const against = (
  machine: Machine,
  spec: StartSpec,
  atWork: number,
  held: boolean,
) => {
  if (!machine.connected) return "is off";

  if (
    !machine.placement.takesSessions ||
    (spec.runner !== undefined &&
      !machine.capabilities.runners.includes(spec.runner))
  )
    return "can't run it";

  if (
    held &&
    machine.placement.agents !== undefined &&
    atWork >= machine.placement.agents
  )
    return limitWords(machine, atWork);

  if (machine.hold !== undefined)
    return `takes no new work (${heldBy[machine.hold]})`;

  if (canTakeWork(machine)) return "has just been given all it can take";

  const cause = machine.load?.cause;

  return cause === undefined ? "is full" : `is full (${cause})`;
};

/** How long a need waits for the machine it names to have room. */
const needsWaitFor = Duration.minutes(20);

const folderNeed: Need = {
  what: "checkout",
  why: "Needs it for the folder it works in.",
};

/** A worktree is its branch's own, whatever another machine keeps at that path. */
const worktreeFolder = /(^|\/)[^/]*worktrees?\//;

/** What the machines are asked for a start: `spec` loses the machine it named when that's only wished for or waited for. */
interface Aim {
  readonly spec: StartSpec;
  readonly prefer: ReadonlyArray<MachineId>;
  readonly held: boolean;
  readonly wish?: MachineId;
  readonly need?: Need;
}

/** How often waiting starts are tried again: a reservation running out announces nothing. */
const retryQueuedEvery = Duration.seconds(15);

/** Why a start on a placed machine made no session: no model can take it, the machine couldn't be asked, or its runner refused. */
class Unstarted extends Data.TaggedError("Unstarted")<{
  readonly why: "models" | "link" | "refused";
}> {}

interface WakeRow {
  readonly id: string;
  readonly session: string;
  readonly reason: string;
  readonly message: string;
  readonly at: string;
  readonly files: string | null;
  readonly sent: string | null;
  readonly opencode: string | null;
}

/** The one stored message a session is being sent. */
interface Claim {
  readonly row: Row;
  readonly wake: WakeRow;
  readonly client: WorkerClient;
  readonly opencode: string;
  /** For a wake sent as it arrives: passes it on instead, when its session turns out to have ended. */
  readonly unsent?: Effect.Effect<void, SessionEnded | NoRunner> | undefined;
  /** For a wake sent as it arrives: that open pages are told if it stays stored. */
  readonly news?: boolean | undefined;
}

/** A wake stored as it arrived with nothing ahead of it, until its session's sender claims it. */
type Direct = Required<Pick<Claim, "unsent" | "news">> & {
  readonly id: string;
};

/** A session's messages being sent, one at a time: its lock, there only while it's held. */
interface Turn {
  /** Something asked for a send while this one was under way. */
  again: boolean;
  /** Who waits for their own message's first try, by its id. */
  readonly waiting: Map<
    string,
    Deferred.Deferred<void, SessionEnded | NoRunner>
  >;
}

/** What a stored message goes with besides its files: its skills, or the command it runs; and whether it's a checkpoint request. */
const Stored = Schema.fromJsonString(
  Schema.Struct({
    skills: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    command: Schema.optionalKey(RunCommand),
    checkpoint: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeStored = Schema.decodeUnknownSync(Stored);
const encodeStored = Schema.encodeSync(Stored);

/** A wake as the server sends one: a coordinator's may carry request files, or be a checkpoint request, which only the server can say. */
type Sent = Wake & {
  readonly files?: ReadonlyArray<string> | undefined;
  readonly checkpoint?: boolean | undefined;
};

const FileIds = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeFileIds = Schema.decodeUnknownSync(FileIds);
const encodeFileIds = Schema.encodeSync(FileIds);

const MachineIds = Schema.fromJsonString(Schema.Array(MachineId));
const decodeMachineIds = Schema.decodeUnknownSync(MachineIds);
const encodeMachineIds = Schema.encodeSync(MachineIds);

interface Watched {
  readonly state: string;
  readonly until: string | null;
  readonly since: number;
  activity: number | undefined;
}

const decodeSession = Schema.decodeUnknownSync(Session);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeWorkId = Schema.decodeUnknownSync(WorkId);
const decodeCoordinatorId = Schema.decodeUnknownSync(CoordinatorId);
const decodeRunner = Schema.decodeUnknownSync(Runner);

const decodeSettling = Schema.decodeUnknownOption(
  Schema.Struct({ held: HeldId }),
);

const encodeMoved = Schema.encodeSync(Schema.fromJsonString(Moved));
const StoppedJson = Schema.fromJsonString(Stopped);
const encodeStopped = Schema.encodeSync(StoppedJson);
const decodeStopped = Schema.decodeUnknownSync(StoppedJson);

const ownerJson = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownSync(ownerJson);
const encodeJson = Schema.encodeSync(ownerJson);

const present = (entries: ReadonlyArray<readonly [string, unknown]>) =>
  Object.fromEntries(entries.filter(([, value]) => value !== null));

const toSession = (row: Row): Session =>
  decodeSession(
    present([
      ["id", row.id],
      ["title", row.title],
      ["role", row.role],
      ["owner", decodeJson(row.owner)],
      ["why", row.why],
      ["until", row.until],
      ["profile", row.profile],
      ["models", row.models === null ? null : decodeJson(row.models)],
      ["position", row.position],
      ["moved", row.moved === null ? null : decodeJson(row.moved)],
      ["stopped", row.stopped === null ? null : decodeJson(row.stopped)],
      ["machine", row.machine],
      ["runner", row.runner],
      ["directory", row.directory],
      ["state", row.state],
      ["startedAt", row.started_at],
      ["endedAt", row.ended_at],
      ["ended", row.ended === null ? null : decodeJson(row.ended)],
      ["replaces", row.replaces],
      ["activity", row.activity],
      ["contextPct", row.context_pct],
      ["stateSince", row.state_at],
      ["queued", row.queued === 1 ? true : null],
      ["wished", row.wished === null ? null : decodeJson(row.wished)],
    ]),
  );

const toOwner = (row: Row): Owner => toSession(row).owner;

/** Found gone rather than ended: it never takes the place of who did end it. */
const gone: Ended = { by: "gone" };

/** How the Log says who ended a session and why. */
const endedWords = (ended: Ended) =>
  [
    whoEnded(ended, "it"),
    ...(ended.reason === undefined ? [] : [ended.reason]),
  ].join(", ");

/** An answer's session ends as whoever answered it. */
const answerer = (
  { decidedBy }: NonNullable<HeldItem["answer"]>,
  reason: string,
): Ended =>
  decidedBy === undefined
    ? { by: "user", reason }
    : { by: "agent", ...decidedBy, reason };

const ownerKey = (owner: Owner) =>
  [
    owner.coordinator,
    owner.work ?? "",
    owner.parent ?? "",
    owner.run ?? "",
    owner.flagged ?? "",
  ].join("|");

/** A transport failure the channel's retry covers: the link dropped under the call. */
const isTransport = (error: { readonly _tag: string }) =>
  Predicate.isTagged(error, "RpcClientError");

class MachineGone extends Schema.TaggedError<MachineGone>()("MachineGone", {
  machine: Schema.String,
}) {}

const retries = 3;
const retryEvery = Duration.seconds(1);

/** How long a worker has to answer a send; its own limit is 60 seconds, so this is for one that never does. */
const sendLimit = Duration.seconds(90);

/** How long a worker gets to say whether a session read a wake. */
const readWithin = Duration.seconds(10);

/** How long going back up a list may wait on its machine; a send goes on without it. */
const goBackLimit = Duration.seconds(15);

/** How long a worker's fetch of each file a message goes with may take. */
const fileLimit = Duration.minutes(5);

/** How long after each failed send in a row a stored message is tried again. */
const tryAgainAfter = [
  Duration.seconds(15),
  Duration.seconds(30),
  Duration.minutes(1),
] as const;

const limitFor = (files: ReadonlyArray<unknown> | undefined) =>
  Duration.sum(sendLimit, Duration.times(fileLimit, files?.length ?? 0));

/**
 * An id OpenCode takes a prompt by, returning the first message when it's sent
 * again: `msg_` and the time as its own ids carry it, so a transcript still
 * sorts by age, like the dashboard's `messageId`.
 */
const openCodeId = Effect.gen(function* () {
  const at = yield* Clock.currentTimeMillis;
  const random = (yield* newId("msg")).slice(-14);

  return `msg_${BigInt.asUintN(48, BigInt(at) * BigInt(4096))
    .toString(16)
    .padStart(12, "0")}${random}`;
});

/** How long a fresh start waits for a session to be archived. */
const archiveLimit = Duration.minutes(1);

/**
 * A start waits this many `retryEvery`s for a machine whose link has just
 * dropped: after a server freeze, links were back within 7 seconds.
 */
const startWaits = 15;

/** A start its machine hasn't answered in this long is said, and gives back its place. It's still waited for. */
const answerWithin = Duration.minutes(10);

/** A machine away longer than this is taken to be off, and a start fails at once. */
const awayBriefly = Duration.minutes(1);
const keptFor = Duration.days(7);

/** The user's words stay longer, as transcripts are split by them. */
const toldKeptFor = Duration.days(90);

/** How long a reviewer's or researcher's report has been out before the sweep ends it: a newer one is the idle event's, which tells the coordinator first. */
const reportedFor = Duration.minutes(10);

/** How long after a message between the user and an agent neither Upkeep nor, while it's unanswered, another agent ends it. */
const talkingFor = Duration.hours(1);

const startedFresh: Ended = {
  by: "upkeep",
  reason: "the coordinator started fresh",
};

const itselfStartedFresh: Ended = {
  by: "upkeep",
  reason: "it was started fresh",
};

/** How long a reviewer or researcher idles, with its worker out of reach, before the sweep ends it without reading its report. */
const unreadableFor = Duration.hours(1);

/** The roles that are done once a turn ends with their report. */
const endsAfterReport: ReadonlyArray<string> = ["reviewer", "researcher"];

/** How long after the server came up a worker idle across the restart is left before it's told to carry on. */
const restartedAfter = Duration.minutes(30);

/** How soon after the server came up a session still counts as idle across the restart: workers report again as they reconnect. */
const reconnectedWithin = Duration.minutes(5);

const carryOnText =
  "Continue: the server restarted while you were working, and your last turn didn't end with a report. Carry on with your work, and finish with a report of what is done and what is left.";

/** What a held failure for a session that keeps stopping partway is about, so its answer knows which session. */
const partwaySubject = (session: string) => `partway:${session}`;

/** Whether an answer is acted on without its coordinator: wiki changes by the wiki, and a choice on a deferred fix, a park or a held trial by the runs. */
const settledItself = (item: HeldItem) => {
  if (item.kind === "wiki-change") return true;

  if (item.answer?.choice === undefined) return false;

  const { run, subject } = item.about;

  return (
    (run !== undefined && subject === deferredFixSubject(run)) ||
    parkSubjectCause(subject) !== undefined ||
    pushNowAutomation(subject) !== undefined
  );
};

/** Whether an answer is passed on to a coordinator: a rule for Machines, or an item that names no session to take it. */
const owedToCoordinator = (item: HeldItem) =>
  item.kind === "permission"
    ? // One given in OpenCode itself asked nothing of Upkeep. Upkeep keeps
      // lasting answers itself, so only `everywhere` asks for a rule, with a
      // card from before that answered `allow-for`
      item.answer?.from !== "opencode" &&
      (item.answer?.picked === "allow-everywhere" ||
        item.answer?.choice === "allow-for")
    : item.about.session === undefined &&
      item.kind !== "unowned-session" &&
      !settledItself(item);

/** The `message` of a `held:<id>` key while its answer has no session to go to: such a key is never pruned. */
const waiting = "waiting";

const midConversation = Duration.hours(1);

/** What a failed turn's second sign of the same trouble is measured over: a second provider error within this, on the same model, moves the session instead of retrying it. */
const retryWindow = Duration.minutes(10);

/** A context failure this soon after a compaction means compacting didn't make it fit. */
const compactionWindow = Duration.minutes(30);

/** How long a machine's model limits are kept before OpenCode is asked again. */
const limitsKeptFor = Duration.minutes(5);

/** How long a session that failed over is quiet about going idle while the retry starts. */
const recoveringFor = Duration.seconds(60);

/** Processor time in the largest whole unit that says something. */
const usedTime = (seconds: number) =>
  seconds >= 3600
    ? `${(seconds / 3600).toFixed(1)} h`
    : seconds >= 60
      ? `${Math.round(seconds / 60)} min`
      : `${Math.round(seconds)} s`;

/** The input to stop a left command, as a coordinator pastes it. */
const encodeStop = Schema.encodeSync(Schema.fromJsonString(StopLeft));

const wordsOf = (text: string) =>
  text
    .split(/\s+/)
    .filter((word) => word !== "")
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(" ");

const refusalText: Record<Refusal, string> = {
  "parent-unknown": "the parent session isn't known",
  "work-unknown": "the work isn't known",
  "run-unknown": "the run is gone",
  "coordinator-unknown": "the coordinator is unknown or retired",
  conflict: "the owner it asks for conflicts with the one it already has",
};

const noRunner = (row: { readonly runner: string; readonly machine: string }) =>
  new NoRunner({
    runner: decodeRunner(row.runner),
    machine: MachineId.make(row.machine),
  });

export const layerSql = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const words = yield* userWords(sql);
    const log = yield* Log.Service;
    const coordinators = yield* Coordinators.Service;
    const hooks = yield* CoordinatorHooks;
    const works = yield* Work.Service;
    const held = yield* Held.Service;
    const asking = yield* Asking;
    const runs = yield* Runs.Service;
    const machines = yield* Machines.Service;
    const channel = yield* Channel;
    const infra = yield* Infra.Service;
    // What each session has a copy of, added where the dashboard reads one
    const copies = yield* Snapshots;
    const config = yield* ServerConfig;
    const requestFiles = yield* Files;
    const signedOut = yield* SignedOut.make;

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<Session>(),
      PubSub.shutdown,
    );

    /** A message the server has something new to add to: a command's id just learned, or its media just recorded. */
    const added = yield* Effect.acquireRelease(
      PubSub.unbounded<{
        readonly session: string;
        readonly message: string;
      }>(),
      PubSub.shutdown,
    );

    /** Keeps what was typed for the message a command made, which holds only what it expanded to. */
    const recordCommand = Effect.fnUntraced(function* (
      message: string,
      { session, name, text }: RunCommand,
    ) {
      yield* sql`INSERT INTO session_commands (session, message, name, text)
        VALUES (${session}, ${message}, ${name}, ${text})
        ON CONFLICT (session, message) DO NOTHING`.pipe(Effect.orDie);
      yield* PubSub.publish(added, { session, message });
    });

    /** A reply whose text could point at a picture or video, so media may be recorded for it. */
    const mayPoint = (message: TranscriptMessage) =>
      message.role === "assistant" && message.text.includes("]");

    const commandsOf = Effect.fnUntraced(function* (
      session: string,
      messages: ReadonlyArray<TranscriptMessage>,
    ) {
      if (!messages.some((message) => message.role === "user"))
        return new Map<string, TypedCommand>();

      const rows = yield* sql<{
        readonly message: string;
        readonly name: string;
        readonly text: string;
      }>`SELECT message, name, text FROM session_commands WHERE session = ${session}`.pipe(
        Effect.orDie,
      );

      return new Map(
        rows.map(({ message, name, text }) => [message, { name, text }]),
      );
    });

    const mediaOf = Effect.fnUntraced(function* (
      session: string,
      messages: ReadonlyArray<TranscriptMessage>,
    ) {
      const media = new Map<string, Array<MessageMedia>>();

      const ids = messages.flatMap((message) =>
        mayPoint(message) ? [message.id] : [],
      );

      if (ids.length === 0) return media;

      const rows = yield* sql<{
        readonly message: string;
        readonly path: string;
        readonly status: MessageMedia["status"];
        readonly file: string | null;
      }>`SELECT message, path, status, file FROM session_media
        WHERE session = ${session} AND ${sql.in("message", ids)}
        ORDER BY rowid`.pipe(Effect.orDie);

      const found = yield* requestFiles.refs(
        rows.flatMap((row) => row.file ?? []),
      );

      const files = new Map(found.map((file) => [file.id, file]));

      for (const { message, path, status, file } of rows) {
        const kept = file === null ? undefined : files.get(file);

        media.set(message, [
          ...(media.get(message) ?? []),
          kept === undefined
            ? { path, status: status === "kept" ? "gone" : status }
            : { path, status, file: kept },
        ]);
      }

      return media;
    });

    /** These messages with what only the server knows of them: the command typed, the media kept, the user's words carried. */
    const withAdded = Effect.fnUntraced(function* (
      session: string,
      messages: ReadonlyArray<TranscriptMessage>,
    ) {
      const typed = yield* commandsOf(session, messages);
      const kept = yield* mediaOf(session, messages);

      return (yield* words.splitFrom(messages)).map((message) => {
        const command =
          message.role === "user" ? typed.get(message.id) : undefined;

        const media =
          message.role === "assistant" ? kept.get(message.id) : undefined;

        return command === undefined && media === undefined
          ? message
          : Object.assign(
              {},
              message,
              command !== undefined && { command },
              media !== undefined && { media },
            );
      });
    });

    /**
     * A followed session's messages with what the server adds. A command's id
     * and a reply's media can come after the message has, so it goes out again
     * once they're known. One this follow never carried is read from the
     * session's newest page.
     */
    const followAdded = <E>(
      session: string,
      worker: WorkerClient,
      messages: Stream.Stream<TranscriptMessage, E>,
      brief?: boolean,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const later = yield* PubSub.subscribe(added);
          const said = new Map<string, TranscriptMessage>();

          const read = (id: string) =>
            worker["worker.transcript"]({
              session: decodeSessionId(session),
              limit: 40,
              ...(brief !== undefined && { brief }),
            }).pipe(
              Effect.map((page) =>
                page.messages.find((each) => each.id === id),
              ),
              // A worker that's away or stopping can't end the follow from here
              Effect.catchCause(() => Effect.succeed(undefined)),
            );

          return Stream.merge(
            messages,
            Stream.fromSubscription(later).pipe(
              Stream.filter((each) => each.session === session),
              Stream.map((each) => each.message),
            ),
            { haltStrategy: "left" },
          ).pipe(
            // One at a time, so a message sent again never overtakes itself
            Stream.mapEffect(
              Effect.fnUntraced(function* (next) {
                const message = Predicate.isString(next)
                  ? (said.get(next) ?? (yield* read(next)))
                  : next;

                if (message === undefined) return [];

                if (message.role === "user" || mayPoint(message))
                  said.set(message.id, message);

                return yield* withAdded(session, [message]);
              }),
            ),
            Stream.flattenIterable,
          );
        }),
      );

    /** Held for database work only, never across a call to a worker. */
    const state = yield* Semaphore.make(1);
    const turns = new Map<string, Turn>();
    /** The stored messages being sent, which stay where they are until answered. */
    const inFlight = new Set<string>();

    /** The sessions whose last send failed: how many have in a row, whether another try is due, and whether it stalled. */
    const unanswered = new Map<
      string,
      { tries: number; due: boolean; stalled: boolean }
    >();

    /** One going back up a list at a time for each session, its lock there only while waited on. */
    const returning = new Map<
      string,
      { readonly lock: Semaphore.Semaphore; users: number }
    >();

    /** One pass over the waiting starts at a time, so each is placed before the next. */
    const draining = yield* Semaphore.make(1);
    /** Waiting starts still being made, which a later pass leaves alone. */
    const launching = new Set<string>();
    /** Gives back the machine's place of each of those, for one cancelled meanwhile. */
    const holding = new Map<string, Effect.Effect<void>>();
    const nudge = yield* Queue.sliding<void>(1);
    const drainSoon = Queue.offer(nudge, undefined).pipe(Effect.asVoid);
    /** Waiting starts already warned that no model can take them. */
    const noModelFor = new Set<string>();

    // What the stuck check knows of each starting, running or waiting
    // session: the state it saw, since when, and the newest activity read
    // from its transcript
    const watching = new Map<string, Watched>();

    // Workers' idles in a row that stopped partway, without a report between
    const partway = new Map<string, number>();
    // When a stuck script of each session's was last stopped, in ms
    const scriptsStopped = new Map<string, number>();

    // The last provider error each session was retried on, and when
    const retried = new Map<string, { model: string; at: number }>();

    // Sessions a failure just moved or retried, until when: their idle is the failed turn's, not news
    const recovering = new Map<string, number>();

    // Each machine's model limits as OpenCode last gave them, and when
    const limitCache = new Map<string, { at: number; limits: Limits }>();

    // Workers told to carry on after a restart, until their next idle
    const nudged = new Set<string>();

    const bootedAt = yield* DateTime.now;

    const scope = yield* Effect.scope;

    // Items opened in the last few seconds, by the coordinator they wake, and
    // how many items each of them superseded, counted from Held's changes
    const gathering = new Map<CoordinatorId, Array<HeldItem>>();
    const gathered = new Set<string>();
    const repeated = new Map<string, number>();

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const rowOf = (id: string) =>
      sql<Row>`SELECT * FROM sessions WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
        Effect.orDie,
      );

    const requireRow = Effect.fnUntraced(function* (id: SessionId) {
      const row = yield* rowOf(id);

      if (row === undefined) return yield* new SessionNotFound({ session: id });

      return row;
    });

    /** The sessions with something kept to send them. */
    const sentTo = sql<{
      readonly session: string;
    }>`SELECT DISTINCT session FROM session_wakes`.pipe(
      Effect.orDie,
      Effect.map((rows) => new Set(rows.map((row) => row.session))),
    );

    /**
     * Why each of these that takes no messages doesn't, by id: a run's own
     * agent, or an OpenCode subagent.
     */
    const refusals = Effect.fnUntraced(function* (
      sessions: ReadonlyArray<Session>,
    ) {
      const found = new Map<string, Pick<TakesNoMessages, "run" | "parent">>();
      const subagents = new Map<string, SessionId>();

      for (const { id, owner } of sessions) {
        const { run, parent } = owner;

        if (run !== undefined) found.set(id, { run });
        // A subagent has a parent and no start of Upkeep's, which a waiting
        // start's row has none of either
        else if (parent !== undefined && !waitingStart(id))
          subagents.set(id, parent);
      }

      if (subagents.size === 0) return found;

      const started = yield* sql<{
        readonly session: string;
      }>`SELECT session FROM session_starts WHERE ${sql.in("session", [...subagents.keys()])}`.pipe(
        Effect.orDie,
      );

      for (const { session } of started) subagents.delete(session);

      for (const [id, parent] of subagents) found.set(id, { parent });

      return found;
    });

    /** The rows as sessions, each saying whether it takes messages. */
    const described = Effect.fnUntraced(function* (rows: ReadonlyArray<Row>) {
      const sessions = rows.map(toSession);
      const refused = yield* refusals(sessions);

      return sessions.map((session): Session => {
        const why = refused.get(session.id);

        return why === undefined
          ? session
          : Object.assign({}, session, {
              noMessages: why.run === undefined ? "subagent" : "run",
            });
      });
    });

    /** The rows as sessions: each with its copy and, for an idle one with a copy, whether something is kept for it. */
    const attach = Effect.fnUntraced(function* (rows: ReadonlyArray<Row>) {
      const sessions = yield* copies.attach(yield* described(rows));

      const idle = (session: Session) =>
        session.state === "idle" && session.snapshot !== undefined;

      if (!sessions.some(idle)) return sessions;

      const kept = yield* sentTo;

      return sessions.map((session): Session =>
        idle(session) && kept.has(session.id)
          ? Object.assign({}, session, { kept: true })
          : session,
      );
    });

    const publish = Effect.fnUntraced(function* (id: string) {
      const row = yield* rowOf(id);

      if (row !== undefined)
        for (const session of yield* attach([row]))
          yield* PubSub.publish(pubsub, session);
    });

    const note = (
      text: string,
      row: Row,
      level: "info" | "warn" = "info",
      notable = true,
      data?: { readonly session: string; readonly ended: Ended },
    ) => {
      const { work } = toOwner(row);

      return log.append({
        kind: "session",
        text,
        notable,
        level,
        coordinator: decodeCoordinatorId(row.owner_coordinator),
        session: decodeSessionId(row.id),
        ...(work !== undefined && { work }),
        ...(data !== undefined && { data }),
      } satisfies NewEntry);
    };

    const warn = (text: string, coordinator: CoordinatorId) =>
      log.append({
        kind: "system",
        text,
        notable: true,
        level: "warn",
        coordinator,
      });

    const currentSessionOf = (coordinator: CoordinatorId) =>
      coordinators.get({ coordinator }).pipe(
        Effect.map((found) => found.session),
        Effect.catchTag("CoordinatorNotFound", () => Effect.succeed(undefined)),
      );

    /** The newest live session after `row`, following `replaces` forward; undefined when the last one is ended. */
    const latestSuccessor = Effect.fnUntraced(function* (row: Row) {
      let current = row;

      for (;;) {
        const next =
          (yield* sql<Row>`SELECT * FROM sessions WHERE replaces = ${current.id}
            ORDER BY started_at DESC, rowid DESC LIMIT 1`.pipe(
            Effect.orDie,
          ))[0];

        if (next === undefined) return current;

        current = next;
      }
    });

    const liveSuccessor = Effect.fnUntraced(function* (row: Row) {
      const current = yield* latestSuccessor(row);

      return current.id === row.id || current.state === "ended"
        ? undefined
        : current;
    });

    /**
     * The coordinator's current session while it's live, or the live one that
     * replaced it. With neither, its newest live coordinator session is
     * attached in its place, so that's put right once.
     */
    const liveSessionOf = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
    ) {
      const session = yield* currentSessionOf(coordinator);

      const row = session === undefined ? undefined : yield* rowOf(session);

      if (row === undefined) return undefined;

      if (row.state !== "ended") return row;

      const successor = yield* liveSuccessor(row);

      if (successor !== undefined) return successor;

      const others =
        yield* sql<Row>`SELECT * FROM sessions WHERE owner_coordinator = ${coordinator}
          AND role = 'coordinator' AND state != 'ended' ORDER BY started_at DESC, rowid DESC`.pipe(
          Effect.orDie,
        );

      // The newest whose machine is connected, or else the newest of all
      let other = others[0];

      for (const each of others) {
        if (
          Option.isSome(yield* channel.worker(MachineId.make(each.machine)))
        ) {
          other = each;
          break;
        }
      }

      if (other !== undefined)
        yield* coordinators
          .attachSession({ coordinator, session: decodeSessionId(other.id) })
          .pipe(Effect.catchTag("CoordinatorNotFound", () => Effect.void));

      return other;
    });

    /** The row to read a session from: a waiting start that has launched is read from what it became. */
    const readable = (row: Row) =>
      waitingStart(row.id) && row.state === "ended"
        ? latestSuccessor(row)
        : Effect.succeed(row);

    /** What only a session on a machine can be asked, so a waiting start refuses it. */
    const launched = (row: Row) =>
      row.queued === 1 ? Effect.fail(noRunner(row)) : Effect.void;

    const pruneKeys = Effect.gen(function* () {
      const cutoff = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, keptFor),
      );

      yield* sql`DELETE FROM session_says WHERE at < ${cutoff} AND message IS NOT ${waiting}`.pipe(
        Effect.orDie,
      );
      yield* words.prune(
        DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, toldKeptFor),
        ),
      );
    });

    /** Records a dedupe key; true when it wasn't there. */
    const claimKey = Effect.fnUntraced(function* (
      key: string,
      session: string,
      message?: string,
    ) {
      const at = yield* nowIso;

      const claimed = yield* sql<{
        readonly key: string;
      }>`INSERT INTO session_says (key, session, at, message) VALUES (${key}, ${session}, ${at}, ${message ?? null})
        ON CONFLICT (key) DO NOTHING RETURNING key`.pipe(Effect.orDie);

      return claimed.length > 0;
    });

    const hasKey = Effect.fnUntraced(function* (key: string) {
      const found = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE key = ${key}`.pipe(Effect.orDie);

      return found.length > 0;
    });

    /** When the session entered its state (and `until`), in ms: kept in the store so a restart doesn't start the clock again. */
    const sinceOf = Effect.fnUntraced(function* (row: Row) {
      const key = `since:${row.id}:${row.state}:${row.until ?? ""}`;

      yield* claimKey(key, row.id);

      const found = yield* sql<{
        readonly at: string;
      }>`SELECT at FROM session_says WHERE key = ${key}`.pipe(Effect.orDie);

      return DateTime.toEpochMillis(
        DateTime.makeUnsafe(found[0]?.at ?? row.started_at),
      );
    });

    /** Calls the session's machine, retrying a dropped link with the same key; fails `MachineGone` when it isn't connected. */
    const viaWorker = <A, E extends { readonly _tag: string }>(
      machine: string,
      call: (
        client: WorkerClient,
      ) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
    ): Effect.Effect<A, E | RpcClientError.RpcClientError | MachineGone> =>
      Effect.gen(function* () {
        const client = yield* channel.worker(MachineId.make(machine));

        if (Option.isNone(client)) return yield* new MachineGone({ machine });

        return yield* call(client.value);
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced(retryEvery),
          times: retries,
          while: isTransport,
        }),
      );

    /** Whether a machine that fits the request dropped its link under `awayBriefly` ago, so it's likely on its way back. */
    const justAway = Effect.fnUntraced(function* (request: PlaceRequest) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);

      const away = (yield* machines.list()).flatMap((machine) =>
        machine.awaySince !== undefined &&
        now - DateTime.toEpochMillis(machine.awaySince) <
          Duration.toMillis(awayBriefly)
          ? [Object.assign({}, machine, { connected: true })]
          : [],
      );

      return place(request, away) !== undefined;
    });

    /**
     * A stopping worker answers a call in flight as interrupted, just before its
     * link closes: that's a dropped link too, not this fiber being interrupted.
     */
    const answeredAt =
      (machine: string) =>
      <A, E, R>(call: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const exit = yield* Fiber.await(yield* Effect.forkChild(call));

          if (!Exit.hasInterrupts(exit)) return yield* exit;

          // Long enough for the link to have closed
          yield* Effect.sleep(retryEvery);

          return yield* new MachineGone({ machine });
        });

    // ---- owners ---------------------------------------------------------

    const facts = Effect.fnUntraced(function* (request: OwnerRequest) {
      const parent =
        request.parent === undefined
          ? undefined
          : yield* rowOf(request.parent).pipe(
              Effect.map((row) =>
                row === undefined ? undefined : toOwner(row),
              ),
            );

      const work =
        request.work === undefined
          ? undefined
          : yield* works.ownerOf({ work: request.work }).pipe(
              Effect.map((owner) => owner.coordinator),
              Effect.catchTag("WorkNotFound", () => Effect.succeed(undefined)),
            );

      const lookedUpRun =
        request.parent === undefined &&
        request.work === undefined &&
        request.run !== undefined;

      const run =
        lookedUpRun && request.run !== undefined
          ? yield* runs.get({ run: request.run }).pipe(
              Effect.map((found) => found.coordinator),
              Effect.catchTag("RunNotFound", () => Effect.succeed(undefined)),
            )
          : undefined;

      const lookedUpCoordinator =
        request.parent === undefined &&
        request.work === undefined &&
        request.run === undefined &&
        request.coordinator !== undefined;

      const coordinatorActive =
        lookedUpCoordinator && request.coordinator !== undefined
          ? yield* coordinators.get({ coordinator: request.coordinator }).pipe(
              Effect.map((found) => found.state === "active"),
              Effect.catchTag("CoordinatorNotFound", () =>
                Effect.succeed(false),
              ),
            )
          : undefined;

      const asker =
        request.parent === undefined &&
        request.work === undefined &&
        request.run === undefined &&
        request.coordinator === undefined &&
        request.by !== undefined
          ? yield* rowOf(request.by)
          : undefined;

      const by =
        asker?.role === "coordinator" ? toOwner(asker).coordinator : undefined;

      const lookedUpRepo =
        request.parent === undefined &&
        request.work === undefined &&
        request.run === undefined &&
        request.coordinator === undefined &&
        by === undefined &&
        request.repo !== undefined;

      const claimed = lookedUpRepo
        ? yield* coordinators.route({ repo: request.repo })
        : undefined;

      const repo =
        claimed === undefined || claimed.by === "general"
          ? undefined
          : claimed.coordinator;

      return {
        parent,
        work,
        run,
        coordinatorActive,
        by,
        repo,
      } satisfies OwnerFacts;
    });

    const chooseFor = Effect.fnUntraced(function* (request: OwnerRequest) {
      return chooseOwner(request, yield* facts(request));
    });

    /** `start`'s owner: a refusal is its typed error. */
    const ownerForStart = Effect.fnUntraced(function* (request: OwnerRequest) {
      const chosen = yield* chooseFor(request);

      if (Result.isSuccess(chosen)) return chosen.success;

      const reason = chosen.failure;

      if (reason === "work-unknown" && request.work !== undefined)
        return yield* new WorkNotFound({ work: request.work });

      if (reason === "coordinator-unknown" && request.coordinator !== undefined)
        return yield* new CoordinatorNotFound({
          coordinator: request.coordinator,
        });

      return yield* new LinkFailed({ reason, message: refusalText[reason] });
    });

    /** Asks who looks after a session nobody owns; asked again after a rename, the open item takes the new name. */
    const holdUnowned = Effect.fnUntraced(function* (session: Session) {
      const active = (yield* coordinators.list()).filter(
        (found) => found.state === "active",
      );

      const machine = yield* machines.get({ machine: session.machine }).pipe(
        Effect.map((found) => found.name ?? found.id),
        Effect.catchTag("MachineNotFound", () =>
          Effect.succeed(session.machine),
        ),
      );

      yield* held.hold({
        key: `unowned:${session.id}`,
        kind: "unowned-session",
        coordinator: general,
        title: unownedTitle(session.title),
        summary: unownedSummary({
          machine,
          directory: session.directory,
          startedAt: session.startedAt,
          zone: config.zone,
        }),
        recommendation: general,
        choices: active.map((found) => ({ id: found.id, label: found.name })),
        about: { session: session.id },
      });
    });

    const renameUnowned = Effect.fnUntraced(function* (row: Row) {
      if (toOwner(row).flagged !== undefined)
        yield* holdUnowned(toSession(row));
    });

    /** An ended session has nothing left to look after, so its open question is taken back. */
    const withdrawUnowned = Effect.fnUntraced(function* (row: Row) {
      if (toOwner(row).flagged === undefined) return;

      const open = yield* held.list({
        kinds: ["unowned-session"],
        states: ["open"],
        area: "all",
      });

      for (const item of open)
        if (item.about.session === row.id)
          yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
    });

    // ---- failed turns nothing carried on --------------------------------

    const leave = [{ id: "leave", label: "Leave it" }];
    const freshOrLeave = [{ id: "fresh", label: "Start fresh" }, ...leave];

    const heldStopped = (session: string) =>
      held
        .list({ kinds: ["failure"], states: ["open"], area: "all" })
        .pipe(
          Effect.map((items) =>
            items.filter(
              (item) => item.about.subject === stoppedSubject(session),
            ),
          ),
        );

    /** Forgets a failed turn, and takes back its open item: a turn has finished since, or the session has ended. */
    const unstop = Effect.fnUntraced(function* (row: Row) {
      if (row.stopped === null) return;

      yield* sql`UPDATE sessions SET stopped = NULL WHERE id = ${row.id}`.pipe(
        Effect.orDie,
      );
      yield* publish(row.id);

      for (const item of yield* heldStopped(row.id))
        yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
    });

    /** Holds a stuck or stopped session's `failure` card, which goes once a later turn finishes. */
    const holdStopped = Effect.fnUntraced(function* (
      row: Row,
      title: string,
      summary: string,
      choices = freshOrLeave,
    ) {
      const stopped: Stopped = { message: title, at: yield* DateTime.now };

      yield* sql`UPDATE sessions SET stopped = ${encodeStopped(stopped)} WHERE id = ${row.id}`.pipe(
        Effect.orDie,
      );
      yield* publish(row.id);

      if ((yield* heldStopped(row.id)).length > 0) return;

      yield* held.hold({
        key: `${stoppedSubject(row.id)}:${DateTime.formatIso(stopped.at)}`,
        kind: "failure",
        coordinator: decodeCoordinatorId(row.owner_coordinator),
        title,
        summary,
        choices,
        urgent: true,
        about: {
          session: decodeSessionId(row.id),
          subject: stoppedSubject(row.id),
        },
      });
    });

    /**
     * A notice about a stuck or stopped session wakes `coordinator`, unless
     * that's the session itself, which couldn't act on it: the user is told
     * in Decisions instead.
     */
    const tellAbout = Effect.fnUntraced(function* (
      row: Row,
      coordinator: CoordinatorId,
      title: string,
      text: string,
    ) {
      if ((yield* currentSessionOf(coordinator)) !== row.id)
        return yield* wakeCoordinator(coordinator, "worker", text);

      yield* holdStopped(
        row,
        title,
        text.replace(" sessions.transcript reads its output.", ""),
      );
    });

    // ---- profiles -------------------------------------------------------

    /**
     * The coordinator and repositories that choose a session's list: its
     * work's or run's repository before its coordinator.
     */
    const scopeOf = Effect.fnUntraced(function* (owner: Partial<Owner>) {
      const fromWork =
        owner.work === undefined
          ? []
          : yield* works.get({ work: owner.work }).pipe(
              Effect.map((found) => found.repos),
              Effect.catchTag("WorkNotFound", () => Effect.succeed([])),
            );

      const fromRun =
        owner.run === undefined
          ? undefined
          : yield* runs.get({ run: owner.run }).pipe(
              Effect.map((found) => found.bindings.repo),
              Effect.catchTag("RunNotFound", () => Effect.succeed(undefined)),
            );

      return {
        coordinator: owner.coordinator,
        repos: fromRun === undefined ? fromWork : [...fromWork, fromRun],
      };
    });

    /**
     * The models a session of this role and owner may run on, in order: the
     * list of its work's or run's repository, else its coordinator's, else
     * the role's. A session starts on the first.
     */
    const profileFor = Effect.fnUntraced(function* (
      role: Role,
      owner: Partial<Owner>,
    ) {
      const profiles = yield* infra.profiles();

      return modelsFor(profiles, role, yield* scopeOf(owner));
    });

    /** Who a subagent's list is chosen for. General holds what nothing owns; its own lists aren't that session's. */
    const subagentOwner = (owner: Owner | undefined): Partial<Owner> =>
      owner === undefined || owner.flagged !== undefined ? {} : owner;

    /** A subagent OpenCode made for one of Upkeep's roles, which started on that role's list without keeping it. */
    const roleSubagent = (row: Row) =>
      row.parent !== null &&
      row.role !== "coordinator" &&
      row.why === `${row.role} subagent`;

    // ---- cooldowns and limits -------------------------------------------

    /** The models skipped now, by `<provider>/<id>`: each limited one until its reset. */
    const cooledNow = Effect.fnUntraced(function* () {
      const at = yield* nowIso;

      const rows = yield* sql<{
        readonly model: string;
      }>`SELECT model FROM model_cooldowns WHERE until > ${at}`.pipe(
        Effect.orDie,
      );

      return new Set(rows.map((row) => row.model));
    });

    /** Skips a limited model until `until`; a longer cooldown already there stays. */
    const coolDown = Effect.fnUntraced(function* (
      model: string,
      until: DateTime.Utc,
      reason: string,
    ) {
      const at = yield* nowIso;

      yield* sql`DELETE FROM model_cooldowns WHERE until <= ${at}`.pipe(
        Effect.orDie,
      );
      yield* sql`INSERT INTO model_cooldowns (model, until, reason, at)
        VALUES (${model}, ${DateTime.formatIso(until)}, ${reason}, ${at})
        ON CONFLICT (model) DO UPDATE SET reason = excluded.reason, at = excluded.at,
          until = CASE WHEN excluded.until > model_cooldowns.until THEN excluded.until ELSE model_cooldowns.until END`.pipe(
        Effect.orDie,
      );
    });

    /** What a machine's OpenCode says its models can hold, kept a few minutes; empty when it can't say, which takes every model to fit. */
    const limitsOf = Effect.fnUntraced(function* (machine: string) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const kept = limitCache.get(machine);

      if (
        kept !== undefined &&
        now - kept.at < Duration.toMillis(limitsKeptFor)
      )
        return kept.limits;

      const read = yield* viaNewerWorker(
        machine,
        "list or switch models",
        (worker) => worker["worker.models"](),
      ).pipe(Effect.catchCause(() => Effect.succeed(undefined)));

      if (read === undefined) {
        const unknown: Limits = new Map();

        return unknown;
      }

      const limits: Limits = new Map(
        read.flatMap((model) =>
          model.limit === undefined
            ? []
            : [[`${model.providerID}/${model.id}`, model.limit] as const],
        ),
      );

      limitCache.set(machine, { at: now, limits });

      return limits;
    });

    /**
     * What a model OpenCode didn't serve comes to on that computer, asked
     * fresh: with none of its provider's served it isn't signed in there,
     * which is how OpenCode puts no sign-in at all, else only that model is
     * missing. `other` when the computer can't say.
     */
    const unserved = (machine: string, profile: Profile) =>
      viaNewerWorker(machine, "list or switch models", (worker) =>
        worker["worker.models"](),
      ).pipe(
        Effect.map((served): Kind =>
          served.some((model) => model.providerID === providerOf(profile))
            ? "missing"
            : "auth",
        ),
        Effect.catchCause(() => Effect.succeed<Kind>("other")),
      );

    // ---- writing --------------------------------------------------------

    const writeSession = (session: Session, compactedAt?: string) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO sessions (id, title, role, owner, owner_coordinator, owner_work, owner_run, parent, why, until, profile, machine, runner, directory, state, started_at, ended_at, replaces, compacted_at, state_at, models, position, queued, model_at, ended, wished)
          VALUES (${session.id}, ${session.title}, ${session.role}, ${encodeJson(session.owner)}, ${session.owner.coordinator},
            ${session.owner.work ?? null}, ${session.owner.run ?? null}, ${session.owner.parent ?? null}, ${session.why},
            ${session.until ?? null}, ${session.profile}, ${session.machine}, ${session.runner}, ${session.directory},
            ${session.state}, ${DateTime.formatIso(session.startedAt)}, ${session.endedAt === undefined ? null : DateTime.formatIso(session.endedAt)},
            ${session.replaces ?? null}, ${compactedAt ?? null}, ${DateTime.formatIso(session.startedAt)},
            ${session.models === undefined ? null : encodeJson(session.models)}, ${session.position ?? null}, ${session.queued === true ? 1 : null},
            ${DateTime.formatIso(session.startedAt)}, ${session.ended === undefined ? null : encodeJson(session.ended)},
            ${session.wished === undefined ? null : encodeJson(session.wished)})
          ON CONFLICT (id) DO NOTHING`;

        yield* sql`DELETE FROM sessions_search WHERE id = ${session.id}`;
        yield* sql`INSERT INTO sessions_search (title, why, id) VALUES (${session.title}, ${session.why}, ${session.id})`;
      });

    const insertSession = Effect.fnUntraced(function* (
      session: Session,
      compactedAt?: string,
    ) {
      yield* sql
        .withTransaction(writeSession(session, compactedAt))
        .pipe(Effect.orDie);

      yield* publish(session.id);
    });

    /** Marks a session ended and settles the wakes waiting on it. */
    const markEnded = Effect.fnUntraced(function* (
      row: Row,
      ended: Ended = gone,
    ): Effect.fn.Return<void> {
      if (row.state !== "ended") {
        const at = yield* nowIso;
        const who = encodeJson(ended);

        yield* sql`UPDATE sessions SET state = 'ended', ended_at = ${at}, state_at = ${at},
          ended = CASE WHEN ${ended.by === "gone" ? 1 : 0} THEN COALESCE(ended, ${who}) ELSE ${who} END
          WHERE id = ${row.id}`.pipe(Effect.orDie);
      }

      const after = yield* rowOf(row.id);

      if (after === undefined) return;

      yield* publish(row.id);
      yield* drainSoon;
      yield* reclaim(after);
      yield* moveEndedWakes(after);
      yield* withdrawUnowned(after);
      yield* unstop(after);

      if (row.state !== "ended" && after.role !== "coordinator")
        yield* checkpointCheck(
          decodeCoordinatorId(after.owner_coordinator),
        ).pipe(logged("checking for a checkpoint"));
    });

    const wakesOf = (id: string) =>
      sql<WakeRow>`SELECT * FROM session_wakes WHERE session = ${id} ORDER BY at, rowid`.pipe(
        Effect.orDie,
      );

    /** Keeps a wake, and says whether that's news to an open page: an idle session with a copy has its first thing kept. */
    const storeWake = Effect.fnUntraced(function* (
      id: string,
      session: string,
      input: {
        readonly reason: Sent["reason"] | "said";
        readonly message: string;
        readonly files?: ReadonlyArray<string> | undefined;
      },
      extra?: typeof Stored.Type,
    ) {
      const at = yield* nowIso;

      const files =
        input.files === undefined ? null : encodeFileIds(input.files);

      const sent = extra === undefined ? null : encodeStored(extra);
      const row = yield* rowOf(session);
      const first = (yield* wakesOf(session)).length === 0;

      yield* sql`INSERT INTO session_wakes (id, session, reason, message, at, files, sent)
        VALUES (${id}, ${session}, ${input.reason}, ${input.message}, ${at}, ${files}, ${sent}) ON CONFLICT (id) DO NOTHING`.pipe(
        Effect.orDie,
      );

      if (row?.state !== "idle" || !first) return false;

      return (yield* attach([row])).some((each) => each.kept === true);
    });

    /** `storeWake`, telling open pages of it; not for inside a transaction, which publishes once it's through. */
    const keepWake = Effect.fnUntraced(function* (
      ...wake: Parameters<typeof storeWake>
    ) {
      if (yield* storeWake(...wake)) yield* publish(wake[1]);
    });

    /** The `files` a wake's message goes with, named as it's sent; the worker fetches them. */
    const attached = Effect.fnUntraced(function* (
      ids: ReadonlyArray<string> | undefined,
    ) {
      const files = ids === undefined ? [] : yield* requestFiles.refs(ids);

      return files.length === 0 ? {} : { files };
    });

    /**
     * Makes this the one message its session is being sent. The caller holds
     * `state`. One that moved gets a new id, as OpenCode refuses an id in a
     * second session.
     */
    const claim = Effect.fnUntraced(function* (
      row: Row,
      wake: WakeRow,
      client: WorkerClient,
    ) {
      const opencode =
        wake.opencode ||
        (wake.opencode === null && wake.id.startsWith("msg_")
          ? wake.id
          : yield* openCodeId);

      yield* sql`UPDATE session_wakes SET opencode = ${opencode} WHERE id = ${wake.id}`.pipe(
        Effect.orDie,
      );
      inFlight.add(wake.id);

      return { row, wake, client, opencode };
    });

    /** Claims a session's oldest stored wake, while its machine is connected and it's neither ended nor compacting. */
    const claimNext = (
      id: string,
      direct: Direct | undefined,
    ): Effect.Effect<Claim | undefined> =>
      state.withPermits(1)(
        Effect.gen(function* () {
          const row = yield* rowOf(id);

          if (
            row === undefined ||
            row.queued === 1 ||
            row.state === "ended" ||
            row.state === "compacting" ||
            (yield* copies.leaving).has(id)
          )
            return undefined;

          const client = yield* channel.worker(MachineId.make(row.machine));

          if (Option.isNone(client)) return undefined;

          const wake = (yield* wakesOf(id))[0];

          if (wake === undefined) return undefined;

          const claimed = yield* claim(row, wake, client.value);

          return wake.id === direct?.id
            ? { ...claimed, unsent: direct.unsent, news: direct.news }
            : claimed;
        }),
      );

    /** A coordinator's message carries what it hasn't been told of the user's words. */
    const telling = <A, E, R>(
      row: Row,
      key: string,
      message: string,
      send: (message: string) => Effect.Effect<A, E, R>,
    ) =>
      row.role === "coordinator"
        ? words.inFront(
            decodeCoordinatorId(row.owner_coordinator),
            key,
            message,
            send,
          )
        : send(message);

    /** One try of a claimed message; none when it goes unanswered past its limit. */
    const transmit = Effect.fnUntraced(function* ({
      row,
      wake,
      client,
      opencode,
    }: Claim) {
      const extra = wake.sent === null ? {} : decodeStored(wake.sent);
      const ids = wake.files === null ? undefined : decodeFileIds(wake.files);
      const files = yield* attached(ids);
      const command = extra.command;
      const session = decodeSessionId(row.id);

      return yield* (
        command === undefined
          ? // Only the user's own message is filed under its id, so only it is shown split
            telling(
              row,
              wake.reason === "said" ? opencode : `wake:${opencode}`,
              wake.message,
              (message: string) =>
                viaWorker(row.machine, (worker) =>
                  worker["worker.message"]({
                    key: opencode,
                    session,
                    message,
                    ...(extra.skills !== undefined && { skills: extra.skills }),
                    ...files,
                  }),
                ),
            ).pipe(Effect.as(undefined))
          : client["worker.command"]({
              key: command.key,
              session,
              name: command.name,
              text: command.text,
              ...(command.skills !== undefined && { skills: command.skills }),
              ...(command.steer !== undefined && { steer: command.steer }),
              ...files,
            })
      ).pipe(
        answeredAt(row.machine),
        Effect.result,
        Effect.timeoutOption(limitFor(ids)),
      );
    });

    /** Sends a claimed message and deals with how that ends; false once nothing more should follow it for now. */
    const attempt = (claimed: Claim, turn: Turn) =>
      Effect.gen(function* () {
        const { row, wake } = claimed;
        const extra = wake.sent === null ? {} : decodeStored(wake.sent);
        const command = extra.command;
        const answer = yield* transmit(claimed);

        const failure =
          Option.isSome(answer) && Result.isFailure(answer.value)
            ? answer.value.failure
            : undefined;

        const delivered =
          Option.isSome(answer) && Result.isSuccess(answer.value)
            ? answer.value
            : undefined;

        // A command takes no id, so one that may have run isn't sent again,
        // and one the session refuses would hold up all behind it
        const dropped =
          command === undefined
            ? undefined
            : Option.isNone(answer)
              ? `${row.title} (${row.id}) didn't answer /${command.name}, which was kept for it, so it may or may not have run. Check before sending it again.`
              : !Predicate.isTagged(failure, "RunnerFailed")
                ? undefined
                : // The worker's words for a command cut off during its call
                  failure.message.includes("isn't known whether")
                  ? `${row.title} (${row.id}) was sent /${command.name}, which was kept for it: ${failure.message}`
                  : `${row.title} (${row.id}) refused /${command.name}, which was kept for it, so it didn't run: ${failure.message}`;

        const next = yield* state.withPermits(1)(
          Effect.gen(function* () {
            inFlight.delete(wake.id);

            const current = yield* rowOf(row.id);
            const ended = current === undefined || current.state === "ended";
            const gone = Predicate.isTagged(failure, "NotRunningHere");
            const done = delivered !== undefined || dropped !== undefined;

            const takenBack =
              !done && claimed.unsent !== undefined && (gone || ended);

            if (done || takenBack)
              yield* sql`DELETE FROM session_wakes WHERE id = ${wake.id}`.pipe(
                Effect.orDie,
              );

            // Queued behind a turn, so OpenCode would drop it if the session were archived now
            if (
              delivered !== undefined &&
              Result.isSuccess(delivered) &&
              command === undefined &&
              !isCheckpoint(wake) &&
              current !== undefined &&
              current.state !== "idle"
            )
              yield* sql`INSERT INTO session_accepted (id, session, reason, message, at, files, sent, opencode)
                VALUES (${wake.id}, ${row.id}, ${wake.reason}, ${wake.message}, ${wake.at}, ${wake.files}, ${wake.sent}, ${claimed.opencode})
                ON CONFLICT (id) DO NOTHING`.pipe(Effect.orDie);

            if (
              command !== undefined &&
              delivered?.success?.message !== undefined
            )
              // Under the session it ran in, which a fresh start may have changed
              yield* recordCommand(
                delivered.success.message,
                Object.assign({}, command, {
                  session: decodeSessionId(row.id),
                }),
              );

            if (done) return "done" as const;

            if (takenBack) return "takenBack" as const;

            if (ended) return "ended" as const;

            return gone ? ("gone" as const) : ("unanswered" as const);
          }),
        );

        // Replaced while this was on its way to it
        if (next === "done" && delivered !== undefined) {
          const latest = yield* rowOf(row.id);

          if (latest?.state === "ended" && (yield* reclaim(latest)))
            yield* passOn(latest);
        }

        const waiting = turn.waiting.get(wake.id);

        turn.waiting.delete(wake.id);

        if (next === "takenBack" && claimed.unsent !== undefined) {
          const passed = yield* Effect.exit(claimed.unsent);

          if (waiting !== undefined) yield* Deferred.done(waiting, passed);

          return { more: true, told: Effect.void };
        }

        if (next === "unanswered") {
          if (claimed.news === true) yield* publish(row.id);

          // The worker's own limit comes back as RunnerFailed; a dropped link fails fast
          yield* tryLater(
            row.id,
            Option.isNone(answer) ||
              Predicate.isTagged(failure, "RunnerFailed"),
          );
        } else {
          unanswered.delete(row.id);
        }

        if (dropped !== undefined)
          yield* tellAbout(
            row,
            decodeCoordinatorId(row.owner_coordinator),
            `A command for ${row.title} didn't go through`,
            dropped,
          );

        const latest = yield* rowOf(row.id);

        if (next === "gone" && latest !== undefined) yield* markEnded(latest);

        if (next === "ended" && latest !== undefined) yield* passOn(latest);

        return {
          more: next !== "unanswered",
          // Told once the turn is let go, if nothing follows
          told:
            waiting === undefined
              ? Effect.void
              : Deferred.succeed(waiting, undefined),
        };
      }).pipe(
        Effect.ensuring(Effect.sync(() => inFlight.delete(claimed.wake.id))),
      );

    const drain = (
      id: string,
      turn: Turn,
      direct: Direct | undefined,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        // Before the first send, and off the path of whoever stored the message
        yield* goBack(id);

        let next = yield* claimNext(id, direct);

        // Kept rather than sent, so open pages are told of it
        if (next === undefined && direct?.news === true) yield* publish(id);

        for (;;) {
          let told: Effect.Effect<unknown> = Effect.void;

          if (next !== undefined) {
            const tried = yield* attempt(next, turn);

            told = tried.told;

            if (!tried.more) {
              turns.delete(id);
              yield* told;

              return;
            }
          } else {
            unanswered.delete(id);
          }

          turn.again = false;
          next = yield* claimNext(id, direct);

          if (next === undefined) {
            // Looked at and let go in one step, so no send asked for is missed
            const over = yield* Effect.sync(() => {
              if (turn.again) return false;

              turns.delete(id);

              return true;
            });

            if (over) {
              unanswered.delete(id);
              yield* told;

              return;
            }
          }

          yield* told;
        }
      });

    /** Gives the caller a session's turn to send, or none while something is being sent there, whose sender then goes round again. */
    const takeTurn = (id: string) =>
      Effect.sync(() => {
        const busy = turns.get(id);

        if (busy !== undefined) {
          busy.again = true;

          return undefined;
        }

        const turn: Turn = { again: false, waiting: new Map() };

        turns.set(id, turn);

        return turn;
      });

    /** Sends a session's stored messages in a fiber of its own, keeping the turn until there's none it can send. */
    const run = (id: string, turn: Turn, direct?: Direct) =>
      drain(id, turn, direct).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Sessions: sending stored messages failed", cause),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            if (turns.get(id) === turn) turns.delete(id);

            return Effect.forEach(
              turn.waiting.values(),
              (waiting) => Deferred.succeed(waiting, undefined),
              { discard: true },
            );
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      );

    /**
     * Sends a session's stored messages, oldest first and one at a time. With
     * `own`, one the caller just stored, waits for its first try, unless
     * something is already being sent there or the last send stalled, so
     * nothing waits behind a send that hangs.
     */
    const deliverStored = Effect.fnUntraced(function* (
      id: string,
      own?: string,
    ): Effect.fn.Return<void> {
      if ((yield* wakesOf(id)).length === 0) return;

      const waited = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const turn = yield* takeTurn(id);

          if (turn === undefined) return undefined;

          const done =
            own === undefined || unanswered.get(id)?.stalled === true
              ? undefined
              : yield* Deferred.make<void, SessionEnded | NoRunner>();

          if (own !== undefined && done !== undefined)
            turn.waiting.set(own, done);

          yield* run(id, turn);

          return done;
        }),
      );

      if (waited !== undefined)
        yield* Deferred.await(waited).pipe(Effect.orDie);
    });

    /** Tries again later what a session didn't take; its machine reconnecting tries sooner. */
    const tryLater = (id: string, stalled: boolean): Effect.Effect<void> =>
      Effect.suspend(() => {
        const entry = unanswered.get(id) ?? { tries: 0, due: false, stalled };

        entry.stalled = stalled;
        unanswered.set(id, entry);

        if (entry.due) return Effect.void;

        const wait = tryAgainAfter[entry.tries] ?? tryAgainAfter[2];

        entry.tries += 1;
        entry.due = true;

        return Effect.sleep(wait).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              entry.due = false;

              return deliverStored(id);
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logError("Sessions: trying a send again failed", cause),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      });

    /** A session's stored wakes, but for the one being sent. The caller holds `state`. */
    const unsentOn = (id: string) =>
      wakesOf(id).pipe(
        Effect.map((wakes) => wakes.filter((wake) => !inFlight.has(wake.id))),
      );

    const isCheckpoint = (wake: WakeRow) =>
      wake.sent !== null && decodeStored(wake.sent).checkpoint === true;

    /** Deletes a stored wake; a checkpoint request's mark is cleared with it. */
    const dropWake = Effect.fnUntraced(function* (row: Row, wake: WakeRow) {
      yield* sql`DELETE FROM session_wakes WHERE id = ${wake.id}`.pipe(
        Effect.orDie,
      );

      if (isCheckpoint(wake))
        yield* hooks.dropCheckpoint(
          decodeCoordinatorId(row.owner_coordinator),
          wake.at,
        );
    });

    const acceptedBy = (id: string) =>
      sql<WakeRow>`SELECT * FROM session_accepted WHERE session = ${id} ORDER BY at, rowid`.pipe(
        Effect.orDie,
      );

    const forgetAccepted = (id: string) =>
      sql`DELETE FROM session_accepted WHERE id = ${id}`.pipe(Effect.orDie);

    /**
     * The wakes OpenCode accepted for a session that its agent hasn't read, by
     * its transcript; those it has are forgotten. One that can't be read
     * counts as unread, as a wake sent twice is better than one lost.
     */
    const unread = Effect.fnUntraced(function* (row: Row) {
      const left: Array<WakeRow> = [];

      for (const wake of yield* acceptedBy(row.id)) {
        const read = yield* viaWorker(row.machine, (worker) =>
          worker["worker.transcriptMessage"]({
            session: decodeSessionId(row.id),
            message: wake.opencode ?? wake.id,
          }),
        ).pipe(Effect.timeoutOption(readWithin), Effect.exit);

        if (Exit.isSuccess(read) && Option.isSome(read.value))
          yield* forgetAccepted(wake.id);
        else left.push(wake);
      }

      return left;
    });

    /** Puts what a session never read back with its stored wakes, to be moved as they are. The caller holds `state`, and has ended the session. */
    const requeue = Effect.fnUntraced(function* (
      row: Row,
      wakes: ReadonlyArray<WakeRow>,
    ) {
      for (const wake of wakes) {
        yield* sql`INSERT INTO session_wakes (id, session, reason, message, at, files, sent, opencode)
          VALUES (${wake.id}, ${row.id}, ${wake.reason}, ${wake.message}, ${wake.at}, ${wake.files}, ${wake.sent}, '')
          ON CONFLICT (id) DO NOTHING`.pipe(Effect.orDie);
        yield* forgetAccepted(wake.id);
      }
    });

    /** `unread` and `requeue` for a session already ended. True when there were any. */
    const reclaim = Effect.fnUntraced(function* (row: Row) {
      const left = yield* unread(row);

      if (left.length === 0) return false;

      yield* state.withPermits(1)(requeue(row, left));

      return true;
    });

    /**
     * Moves those to another session, where they need new OpenCode ids. A
     * checkpoint request is only for the session it was sent to, so it's
     * dropped instead. The caller holds `state`.
     */
    const moveWakes = Effect.fnUntraced(function* (from: Row, to: string) {
      for (const wake of yield* unsentOn(from.id))
        if (isCheckpoint(wake)) yield* dropWake(from, wake);
        else
          yield* sql`UPDATE session_wakes SET session = ${to}, opencode = '' WHERE id = ${wake.id}`.pipe(
            Effect.orDie,
          );
    });

    /** Passes on what an ended session was being sent, now that has failed: to its live successor, or as any ending session's. */
    const passOn = (row: Row): Effect.Effect<void> =>
      Effect.gen(function* () {
        const found =
          (yield* liveSuccessor(row)) ??
          (row.role === "coordinator"
            ? yield* liveSessionOf(decodeCoordinatorId(row.owner_coordinator))
            : undefined);

        if (found === undefined) return yield* moveEndedWakes(row);

        const moved = yield* state.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* rowOf(found.id))?.state === "ended") return false;

            yield* moveWakes(row, found.id);

            return true;
          }),
        );

        return yield* moved ? deliverStored(found.id) : passOn(row);
      });

    /**
     * His replies are never archived away: when a session ends, the replies
     * still waiting on it go to its coordinator's current session, said to
     * come from it. Other wakes die with the session. With nowhere to go the
     * replies stay stored, for a fresh session to inherit. Moving them holds
     * `state`, so a wake being stored for the session can't slip in after. One
     * being sent stays until it's answered.
     */
    const moveEndedWakes = Effect.fnUntraced(function* (
      row: Row,
    ): Effect.fn.Return<void> {
      // Puts an ended current session right first: under `state` it can't
      yield* liveSessionOf(decodeCoordinatorId(row.owner_coordinator));

      const target = yield* state.withPermits(1)(
        Effect.gen(function* () {
          const coordinator = decodeCoordinatorId(row.owner_coordinator);
          const current = yield* currentSessionOf(coordinator);

          const currentRow =
            current === undefined ? undefined : yield* rowOf(current);

          const found =
            currentRow === undefined || currentRow.id === row.id
              ? undefined
              : currentRow.state === "ended"
                ? yield* liveSuccessor(currentRow)
                : currentRow;

          const wakes = yield* unsentOn(row.id);

          for (const wake of wakes)
            if (wake.reason !== "reply") yield* dropWake(row, wake);

          if (found === undefined) return undefined;

          for (const wake of wakes) {
            if (wake.reason !== "reply") continue;

            yield* sql`UPDATE session_wakes SET session = ${found.id}, opencode = '',
              message = ${`From ${row.title}, which ended: ${wake.message}`} WHERE id = ${wake.id}`.pipe(
              Effect.orDie,
            );
          }

          return found;
        }),
      );

      if (target !== undefined) yield* deliverStored(target.id);
    });

    // ---- wake -----------------------------------------------------------

    /**
     * Stores a wake for a session that was live when asked, then sends it.
     * Under `state` it reads the session again: an ended one sends the wake on
     * to its successor instead of storing it. It goes behind any already
     * stored, so no wake overtakes an older one, and is only waited for when
     * nothing is being sent there.
     */
    const wakeLive = Effect.fnUntraced(function* (
      row: Row,
      input: Sent,
    ): Effect.fn.Return<void, SessionEnded | NoRunner> {
      const key = yield* newId("wake");

      const known = yield* machines
        .get({ machine: MachineId.make(row.machine) })
        .pipe(
          Effect.map(() => true),
          Effect.catchTag("MachineNotFound", () => Effect.succeed(false)),
        );

      if (!known && row.queued !== 1) return yield* noRunner(row);

      const done = yield* Deferred.make<void, SessionEnded | NoRunner>();

      // For one sent as it arrives, so it isn't lost with a session that has ended
      const unsent: Effect.Effect<void, SessionEnded | NoRunner> = Effect.gen(
        function* () {
          const latest = (yield* rowOf(row.id)) ?? row;

          if (latest.state !== "ended") yield* markEnded(latest);

          return yield* wakeEnded(latest, input);
        },
      );

      const outcome = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const stored = yield* state.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* rowOf(row.id);

              if (current === undefined || current.state === "ended")
                return "ended" as const;

              const news = yield* storeWake(
                key,
                row.id,
                input,
                input.checkpoint === true ? { checkpoint: true } : undefined,
              );

              const client = yield* channel.worker(MachineId.make(row.machine));

              const turn =
                current.state === "compacting" ||
                current.queued === 1 ||
                (yield* copies.leaving).has(row.id) ||
                Option.isNone(client)
                  ? undefined
                  : yield* takeTurn(row.id);

              if (turn === undefined)
                return { news, turn: undefined, direct: undefined };

              const direct: Direct | undefined =
                (yield* wakesOf(row.id)).length === 1
                  ? { id: key, unsent, news }
                  : undefined;

              return { news: false, turn, direct };
            }),
          );

          if (stored === "ended" || stored.turn === undefined) return stored;

          const wait =
            stored.direct !== undefined ||
            unanswered.get(row.id)?.stalled !== true;

          if (wait) stored.turn.waiting.set(key, done);

          yield* run(row.id, stored.turn, stored.direct);

          return wait ? ("wait" as const) : stored;
        }),
      );

      if (outcome === "wait") return yield* Deferred.await(done);

      if (outcome === "ended")
        return yield* wakeEnded((yield* rowOf(row.id)) ?? row, input);

      if (outcome.news) yield* publish(row.id);
    });

    /**
     * An ended session's wake goes to its newest successor, or for a
     * coordinator's to the session it has now; else it fails `SessionEnded`.
     * A checkpoint request is never passed on: it fails as undeliverable, and
     * Coordinators clears its mark.
     */
    const wakeEnded = Effect.fnUntraced(function* (
      row: Row,
      input: Sent,
    ): Effect.fn.Return<void, SessionEnded | NoRunner> {
      const live = Effect.gen(function* () {
        return (
          (yield* liveSuccessor(row)) ??
          (row.role === "coordinator"
            ? yield* liveSessionOf(decodeCoordinatorId(row.owner_coordinator))
            : undefined)
        );
      });

      let successor = yield* live;

      // A sleeping coordinator is started with what was sent to it
      if (
        successor === undefined &&
        row.role === "coordinator" &&
        input.checkpoint !== true
      ) {
        if (yield* wakeAsleep(row, input)) return;

        // Woken by something else meanwhile
        successor = yield* live;
      }

      if (successor === undefined)
        return yield* new SessionEnded({ session: decodeSessionId(row.id) });

      // Not `SessionEnded`, which would say nothing reaches the coordinator
      if (input.checkpoint === true) return yield* noRunner(successor);

      return yield* wakeLive(successor, {
        session: decodeSessionId(successor.id),
        reason: input.reason,
        message: input.message,
        files: input.files,
      });
    });

    /** Whether the coordinator was asleep, and is now started with the message. */
    const wakeAsleep = (row: Row, input: Pick<Sent, "message" | "files">) => {
      const coordinator = decodeCoordinatorId(row.owner_coordinator);

      return hooks
        .wakeUp({
          coordinator,
          message: input.message,
          files: input.files,
        })
        .pipe(
          Effect.catchTags({
            CoordinatorNotFound: () => Effect.succeed(false),
            CoordinatorRetired: () => Effect.succeed(false),
          }),
          // Not `SessionEnded`: it still sleeps, and the next try may start it
          Effect.catch((error) =>
            warn(
              `Couldn't start ${coordinator} from sleep: ${error._tag}`,
              coordinator,
            ).pipe(
              Effect.andThen(
                currentSessionOf(coordinator).pipe(
                  Effect.flatMap((session) =>
                    session === undefined
                      ? Effect.void
                      : holdUnreachable(coordinator, session),
                  ),
                ),
              ),
              Effect.andThen(Effect.fail(new NoRunner({}))),
            ),
          ),
        );
    };

    const wake = Effect.fn("Sessions.wake")(function* (input: Sent) {
      const row = yield* requireRow(input.session);

      return yield* row.state === "ended"
        ? wakeEnded(row, input)
        : wakeLive(row, input);
    });

    /** Says in Decisions that nothing sent to a coordinator arrives, once for each session it was lost with. */
    const holdUnreachable = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      session: SessionId,
    ) {
      const found = yield* coordinators
        .get({ coordinator })
        .pipe(Effect.option);

      if (Option.isNone(found) || found.value.state !== "active") return;

      if ((yield* heldStopped(session)).length > 0) return;

      yield* held.hold({
        key: `${stoppedSubject(session)}:unreachable`,
        kind: "failure",
        coordinator,
        title: `${found.value.name} can't be woken`,
        summary: `The session for ${found.value.name} has ended and it has no other, so nothing sent to it arrives. Start fresh, and its unread messages are in its brief.`,
        choices: freshOrLeave,
        about: { session, subject: stoppedSubject(session) },
      });
    });

    /** Takes that back once the coordinator has a live session again. */
    const withdrawUnreachable = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
    ) {
      const open = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      for (const item of open) {
        const session = item.about.session;

        if (
          item.coordinator !== coordinator ||
          session === undefined ||
          item.about.subject !== stoppedSubject(session)
        )
          continue;

        // A failed turn's item goes as its session ends, so this one's ended session is unreachable
        if ((yield* rowOf(session))?.state !== "ended") continue;

        if (yield* hasLiveSession(coordinator))
          yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
      }
    });

    /** Wakes the coordinator's current session; false, after a warning in the Log, when it couldn't be sent or stored. */
    const tryWakeCoordinator = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      reason: Wake["reason"],
      message: string,
      files?: ReadonlyArray<string>,
      startsFresh?: boolean,
      checkpoint?: boolean,
    ) {
      const session = yield* currentSessionOf(coordinator);

      if (session === undefined) {
        yield* warn(
          `Couldn't wake ${coordinator}: it has no session`,
          coordinator,
        );

        return false;
      }

      return yield* wake({
        session,
        reason,
        message,
        files,
        checkpoint,
      }).pipe(
        Effect.as(true),
        Effect.tapError((error) =>
          warn(`Couldn't wake ${coordinator}: ${error._tag}`, coordinator),
        ),
        Effect.tapErrorTag("SessionEnded", () =>
          startsFresh === true
            ? Effect.void
            : holdUnreachable(coordinator, session),
        ),
        Effect.orElseSucceed(() => false),
      );
    });

    const wakeCoordinator = (
      coordinator: CoordinatorId,
      reason: Wake["reason"],
      message: string,
    ) => tryWakeCoordinator(coordinator, reason, message).pipe(Effect.asVoid);

    const hasLiveSession = (coordinator: CoordinatorId) =>
      liveSessionOf(coordinator).pipe(Effect.map((row) => row !== undefined));

    const isAsleep = (coordinator: CoordinatorId) =>
      coordinators.get({ coordinator }).pipe(
        Effect.map(
          (found) => found.state === "active" && found.asleepAt !== undefined,
        ),
        Effect.catchTag("CoordinatorNotFound", () => Effect.succeed(false)),
      );

    /** Live, or asleep and started by what's sent to it. */
    const reachable = (coordinator: CoordinatorId) =>
      hasLiveSession(coordinator).pipe(
        Effect.flatMap((live) =>
          live ? Effect.succeed(true) : isAsleep(coordinator),
        ),
      );

    // ---- start, link, fresh ---------------------------------------------

    const noRunnerFor = (
      runner: Runner | undefined,
      machine: MachineId | undefined,
      tried: ReadonlyArray<MachineId> = [],
      why?: string,
    ) =>
      new NoRunner({
        ...(runner !== undefined && { runner }),
        ...(machine !== undefined && { machine }),
        ...(tried.length > 0 && { tried }),
        ...(why !== undefined && { why }),
      });

    const kindOf = Effect.fnUntraced(function* (spec: StartSpec) {
      const run =
        spec.run === undefined
          ? Option.none()
          : yield* runs.get({ run: spec.run }).pipe(Effect.option);

      return placedAs(spec, Option.getOrUndefined(run));
    });

    /** `NoRunner` for a start nothing was placed for; a run's agent also says why. */
    const unplaced = Effect.fnUntraced(function* (
      spec: StartSpec,
      prefer: ReadonlyArray<MachineId>,
      kind: PlaceRequest["kind"],
    ) {
      const why =
        spec.run === undefined || spec.machine === undefined
          ? undefined
          : whyNot(
              kind,
              spec,
              (yield* machines.list()).find((each) => each.id === spec.machine),
            );

      return yield* noRunnerFor(spec.runner, spec.machine, prefer, why);
    });

    /** Each machine's live sessions, for spreading what names no machine. */
    const liveByMachine = sql<{
      readonly machine: string;
      readonly live: number;
    }>`SELECT machine, COUNT(*) AS live FROM sessions
      WHERE state IN ('starting', 'running', 'waiting', 'compacting')
      AND queued IS NULL
      GROUP BY machine`.pipe(
      Effect.orDie,
      Effect.map(
        (rows) =>
          new Map(rows.map((row) => [MachineId.make(row.machine), row.live])),
      ),
    );

    /**
     * Where a start may go. A coordinator goes to the machine set for
     * coordinators, in a new folder if the start had one on another. A worker
     * that names no machine stays within its coordinator's list.
     */
    const bounded = Effect.fnUntraced(function* (
      spec: StartSpec,
      coordinator: CoordinatorId,
    ) {
      if (spec.role === "coordinator") {
        const { coordinatorMachine } = yield* infra.settings();

        if (coordinatorMachine === undefined) return { spec, prefer: [] };

        const { directory: _elsewhere, ...rest } = spec;
        const kept = spec.machine === coordinatorMachine ? spec : rest;

        return {
          spec: Object.assign({}, kept, { machine: coordinatorMachine }),
          prefer: [],
        };
      }

      if (spec.machine !== undefined) return { spec, prefer: [] };

      const found = yield* coordinators
        .get({ coordinator })
        .pipe(Effect.option);

      return {
        spec,
        prefer: Option.getOrUndefined(found)?.workerMachines ?? [],
      };
    });

    /** What a start says when it began below the top of its list. */
    const skipped = (profile: Profile, position: number) =>
      position === 0
        ? ""
        : ` (on ${profile}: the first ${position} in its list ${position === 1 ? "is" : "are"} cooled down, not signed in there or too small)`;

    /** Starts given a place that have no session yet, which count toward a machine's limit on agents. */
    const starting = new Map<MachineId, number>();
    const placing = yield* Semaphore.make(1);

    const startingOn = (machine: MachineId, by: number) =>
      starting.set(machine, (starting.get(machine) ?? 0) + by);

    /** Each machine's agents at work or about to be. */
    const atWorkByMachine = Effect.gen(function* () {
      const live = yield* liveByMachine;

      for (const [machine, count] of starting)
        live.set(machine, (live.get(machine) ?? 0) + count);

      return live;
    });

    /** Whether a machine's limit on agents holds this start: not a coordinator's own, nor a worker someone at home waits on. A run's agent is let through by its kind. */
    const limited = Effect.fnUntraced(function* (role: Role, owner: Owner) {
      if (role === "coordinator") return false;

      const { homeCoordinator } = yield* infra.settings();

      return owner.coordinator !== homeCoordinator;
    });

    const requestFor = Effect.fnUntraced(function* (
      aim: Pick<Aim, "spec" | "prefer" | "wish">,
      /** The start as asked, when `aim.spec` names a machine it didn't, or not the one it did. */
      asked: StartSpec = aim.spec,
    ): Effect.fn.Return<PlaceRequest> {
      const { spec, prefer, wish } = aim;

      return {
        kind: yield* kindOf(asked),
        ...(spec.runner !== undefined && { runner: spec.runner }),
        ...(spec.machine !== undefined && { machine: spec.machine }),
        ...(wish !== undefined && { wish }),
        ...(prefer.length > 0 && { prefer }),
      };
    });

    /**
     * Picks a machine for a session and reserves its place there. A
     * coordinator takes one with room, else any that can run it. `arrived` is
     * run once the session is recorded, or when its scope closes.
     */
    const placeStart = (aim: Aim, asked: StartSpec = aim.spec) =>
      Effect.acquireRelease(
        placing.withPermits(1)(
          Effect.gen(function* () {
            const request = yield* requestFor(aim, asked);
            const live = yield* liveByMachine;

            const machine = yield* machines
              .place(request, live, {
                reserve: true,
                ...(aim.held && { atWork: yield* atWorkByMachine }),
              })
              .pipe(
                Effect.catchTag("NoMachine", (error) =>
                  aim.spec.role === "coordinator" && error.busy === true
                    ? machines.place(request, live, {
                        reserve: true,
                        anyLoad: true,
                      })
                    : Effect.fail(error),
                ),
              );

            startingOn(machine, 1);

            let counted = true;

            const arrived = Effect.sync(() => {
              if (!counted) return;

              counted = false;
              startingOn(machine, -1);
            });

            return { machine, arrived };
          }),
        ),
        ({ arrived }) => arrived,
      );

    const clock = (at: DateTime.Utc) => {
      const parts = DateTime.toParts(DateTime.setZone(at, config.zone));
      const two = (value: number) => String(value).padStart(2, "0");

      return `${two(parts.hour)}:${two(parts.minute)}`;
    };

    /** The machines a session has run in a folder on: as far as the server knows, the ones that have it. */
    const holdersOf = (directory: string) =>
      sql<{
        readonly machine: string;
      }>`SELECT DISTINCT machine FROM sessions WHERE directory = ${directory} AND queued IS NULL`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows.map((row) => MachineId.make(row.machine))),
      );

    /**
     * What a start that names a machine means by it. A coordinator's agent,
     * and one for a run, mean that machine. A need takes it alone, waiting for
     * room until `needsWaitFor` after it was asked. Anything else is a wish:
     * that machine while it has room, else one of its coordinator's.
     */
    const aimFor = Effect.fnUntraced(function* (
      spec: StartSpec,
      prefer: ReadonlyArray<MachineId>,
      held: boolean,
      askedAt: DateTime.Utc,
      coordinator: CoordinatorId,
    ): Effect.fn.Return<Aim> {
      const named = spec.machine;
      const exact: Aim = { spec, prefer, held };

      // A run's is never moved: a worker that has lost its run would start a
      // second agent beside the one where the run went
      if (
        named === undefined ||
        spec.role === "coordinator" ||
        spec.run !== undefined
      )
        return exact;

      // One nobody knows is a mistake to say, not a wish to pass over
      if (!(yield* machines.list()).some((each) => each.id === named))
        return exact;

      const { machine: _named, ...unnamed } = spec;

      const found = yield* coordinators
        .get({ coordinator })
        .pipe(Effect.option);

      const list = Option.getOrUndefined(found)?.workerMachines ?? [];
      const { directory } = spec;

      const holders =
        directory === undefined ? undefined : yield* holdersOf(directory);

      // The others a wish may go to: any on the list, or those with its folder
      const others =
        holders === undefined
          ? undefined
          : (list.length === 0
              ? holders
              : list.filter((each) => holders.includes(each))
            ).filter((each) => each !== named);

      const need =
        spec.needs ??
        (directory !== undefined &&
        (worktreeFolder.test(directory) || others?.length === 0)
          ? folderNeed
          : undefined);

      if (need === undefined)
        return {
          spec: unnamed,
          prefer: others === undefined ? list : [...others, named],
          held,
          wish: named,
        };

      const waited =
        DateTime.toEpochMillis(yield* DateTime.now) -
        DateTime.toEpochMillis(askedAt);

      return waited >= Duration.toMillis(needsWaitFor)
        ? { spec, prefer: [], held: false, need }
        : { spec: unnamed, prefer: [named], held, wish: named, need };
    });

    /** Why a waiting start waits: for the machine it needs, or what each machine it may go to lacks. */
    const waitingOn = Effect.fnUntraced(function* (
      aim: Aim,
      asked: StartSpec,
      askedAt: DateTime.Utc,
    ) {
      const atWork = yield* atWorkByMachine;
      const known = yield* machines.list();
      const named = known.find((each) => each.id === asked.machine);

      if (aim.need !== undefined && named !== undefined) {
        const why = against(
          named,
          asked,
          atWork.get(named.id) ?? 0,
          aim.held,
        ).replace(/^is full \(.*\)$/, "is full");

        const startsBy = DateTime.addDuration(askedAt, needsWaitFor);

        const by =
          named.connected &&
          DateTime.isGreaterThan(startsBy, yield* DateTime.now)
            ? ` Starts by ${clock(startsBy)} at the latest.`
            : "";

        const need = /[.!?]$/.test(aim.need.why)
          ? aim.need.why
          : `${aim.need.why}.`;

        return `Waiting for ${named.name ?? named.id}, which ${why}. ${need}${by}`;
      }

      // What each machine it may go to lacks
      const may = mayTake(yield* requestFor(aim, asked), known);

      if (may.length === 0) return waitingForRoom;

      const each = may.map(
        (machine) =>
          `${machine.name ?? machine.id} ${against(machine, aim.spec, atWork.get(machine.id) ?? 0, aim.held)}`,
      );

      return `Waiting: ${each.join("; ")}`;
    });

    /** What to keep on a session wished onto one machine and placed on another. */
    const passedOnto = Effect.fnUntraced(function* (
      aim: Aim,
      placed: MachineId,
    ) {
      const named = (yield* machines.list()).find(
        (each) => each.id === aim.wish,
      );

      if (named === undefined || named.id === placed) return undefined;

      const count = (yield* atWorkByMachine).get(named.id) ?? 0;

      return {
        machine: named.id,
        why: against(named, aim.spec, count, aim.held),
      };
    });

    const machineNames = Effect.map(
      machines.list(),
      (known) => (id: MachineId) =>
        known.find((each) => each.id === id)?.name ?? id,
    );

    /**
     * `placeStart`, waiting for a machine whose link has just dropped. A start
     * that queues doesn't wait when every capable machine is busy.
     */
    const placeOrWait = (aim: Aim, queues = false, asked?: StartSpec) =>
      placeStart(aim, asked).pipe(
        Effect.retry({
          schedule: Schedule.spaced(retryEvery),
          times: startWaits,
          while: (error) =>
            queues && error.busy === true
              ? Effect.succeed(false)
              : justAway(error.request),
        }),
      );

    /**
     * An agent that names no folder starts in the scratch folder of its
     * coordinator's session, when that's on the machine it was placed on:
     * OpenCode has that one loaded, and loading a new one can take minutes.
     */
    const inHome = Effect.fnUntraced(function* (
      spec: StartSpec,
      owner: Owner,
      placed: MachineId,
    ) {
      // A flagged owner stands in for nobody: the session has no coordinator
      if (
        spec.directory !== undefined ||
        spec.role === "coordinator" ||
        owner.flagged !== undefined
      )
        return spec;

      const found = yield* coordinators
        .get({ coordinator: owner.coordinator })
        .pipe(Effect.option);

      const current = Option.getOrUndefined(found)?.session;

      if (current === undefined) return spec;

      const home = yield* rowOf(current);

      return home !== undefined &&
        home.state !== "ended" &&
        home.machine === placed &&
        isScratch(home.directory)
        ? Object.assign({}, spec, { directory: home.directory })
        : spec;
    });

    /**
     * Asks the machine a session was placed on to start it, on the first model
     * of its list that isn't cooled down and can hold what it starts with. A
     * start the provider refuses moves down the list as a running turn does:
     * a limit cools the model down, a provider error is retried once, too
     * much context goes to a bigger window. Each attempt has a key of its own,
     * from `keyFor`, kept until the start has a session. One that makes no
     * session gives its reservation back. `overdue` runs once if the machine
     * takes `answerWithin` to answer; the answer is still taken when it comes.
     */
    const launchOn = (
      placed: MachineId,
      spec: StartSpec,
      models: Models,
      brief: string | undefined,
      coordinator: CoordinatorId,
      files: { readonly files?: ReadonlyArray<RequestFile> },
      keyFor: Effect.Effect<string>,
      overdue: Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const sayOverdue = yield* Effect.cached(
          overdue.pipe(logged("saying a start has no answer")),
        );

        const need = estimateTokens(spec.prompt) + estimateTokens(brief ?? "");

        const limits = yield* limitsOf(placed);
        let from = 0;
        let larger: number | undefined;
        let retry = true;
        let refused: Exclude<Kind, "other"> | undefined;

        for (;;) {
          const pick = choose({
            models,
            from,
            cooled: yield* cooledNow(),
            signedOut: yield* signedOut.skipped(placed),
            limits,
            need,
            larger,
          });

          if (pick === undefined)
            return yield* new Unstarted({ why: "models" });

          const key = yield* keyFor;
          const at = yield* nowIso;

          yield* sql`INSERT INTO session_starts (key, session, at) VALUES (${key}, NULL, ${at}) ON CONFLICT (key) DO NOTHING`.pipe(
            Effect.orDie,
          );

          const send = (prompt: string) =>
            viaWorker(placed, (worker) =>
              worker["worker.startSession"]({
                key,
                spec: Object.assign({}, spec, { machine: placed, prompt }),
                profile: pick.profile,
                ...(brief !== undefined && { brief }),
                ...files,
              }),
            ).pipe(
              answeredAt(placed),
              // The same key, so a link that comes back can't start two sessions
              Effect.retry({
                schedule: Schedule.spaced(retryEvery),
                times: startWaits,
                while: (error) =>
                  Predicate.isTagged(error, "MachineGone")
                    ? Effect.flatMap(kindOf(spec), (kind) =>
                        justAway({ kind, machine: placed }),
                      )
                    : Effect.succeed(false),
              }),
            );

          const clockedOut = yield* Effect.sleep(answerWithin).pipe(
            // Apart from this start, so an answer never waits for what's said
            Effect.andThen(Effect.forkIn(sayOverdue, scope)),
            Effect.forkChild,
          );

          const attempt = yield* (
            spec.role === "coordinator" && spec.prompt !== ""
              ? words.inFront(coordinator, `start:${key}`, spec.prompt, send)
              : send(spec.prompt)
          ).pipe(Effect.result, Effect.ensuring(Fiber.interrupt(clockedOut)));

          if (Result.isSuccess(attempt)) {
            const started = attempt.success;

            yield* sql`UPDATE session_starts SET session = ${started.id} WHERE key = ${key}`.pipe(
              Effect.orDie,
            );

            return {
              started,
              profile: pick.profile,
              position: pick.index,
              refused,
            };
          }

          const failure = attempt.failure;

          if (!Predicate.isTagged(failure, "RunnerFailed"))
            return yield* new Unstarted({ why: "link" });

          const said = refusedOf(failure.message);
          const kind = classify(said);

          if (kind === "other") return yield* new Unstarted({ why: "refused" });

          refused = kind;

          const model = modelOf(pick.profile);

          if (kind === "limit") {
            const until = cooldownUntil(said, yield* DateTime.now);

            yield* coolDown(model, until, "limit");
            yield* warn(
              `${model} hit a usage limit starting ${spec.title}: skipped until ${whenText(until)}`,
              coordinator,
            );

            from = pick.index + 1;
            retry = true;
          } else if (kind === "auth") {
            yield* signedOut.record(placed, providerOf(model), said.message);

            from = pick.index + 1;
            retry = true;
          } else if (kind === "provider" && retry) {
            retry = false;
          } else {
            const limit = limits.get(model);

            if (kind === "context" && limit !== undefined)
              larger = capacityOf(limit);

            from = pick.index + 1;
            retry = true;
          }
        }
      }).pipe(Effect.onError(() => machines.release(placed)));

    const noModel = (title: string) =>
      `Couldn't start ${title}: every model in its list is cooled down, not signed in there or too small`;

    /** Tells the coordinator a machine asked to start one of its agents hasn't answered. */
    const sayUnanswered = Effect.fnUntraced(function* (
      machine: MachineId,
      start: { readonly role: Role; readonly title: string },
      coordinator: CoordinatorId,
      more = "",
    ) {
      const name = (yield* machineNames)(machine);
      const text = `${name} hasn't answered after ${Duration.toMinutes(answerWithin)} minutes of starting ${start.role} ${start.title}. It may still start${more}`;

      yield* warn(text, coordinator);

      // Its own session may be the one that hasn't started
      if (start.role !== "coordinator")
        yield* wakeCoordinator(coordinator, "worker", text);
    });

    /** A start its caller is waiting on: anything that makes no session is `NoRunner`. */
    const startOn = (
      {
        machine: placed,
        arrived,
      }: {
        readonly machine: MachineId;
        readonly arrived: Effect.Effect<void>;
      },
      spec: StartSpec,
      models: Models,
      brief: string | undefined,
      coordinator: CoordinatorId,
      files: { readonly files?: ReadonlyArray<RequestFile> },
    ) =>
      launchOn(
        placed,
        spec,
        models,
        brief,
        coordinator,
        files,
        newId("start"),
        arrived.pipe(
          Effect.andThen(drainSoon),
          Effect.andThen(sayUnanswered(placed, spec, coordinator, ".")),
        ),
      ).pipe(
        Effect.catchTag("Unstarted", (unstarted) =>
          Effect.gen(function* () {
            if (unstarted.why === "models")
              yield* warn(noModel(spec.title), coordinator);

            return yield* noRunnerFor(spec.runner, placed);
          }),
        ),
      );

    /** Places the session and starts it, or fails: what `start` doesn't queue. It replaces one, so no limit on agents holds it. */
    const launch = Effect.fnUntraced(function* (
      asked: StartSpec,
      models: Models,
      brief: string | undefined,
      coordinator: CoordinatorId,
      fileIds: ReadonlyArray<string> | undefined,
    ) {
      const files = yield* attached(fileIds);
      const { spec, prefer } = yield* bounded(asked, coordinator);

      const placement = yield* placeOrWait({
        spec,
        prefer,
        held: false,
      }).pipe(
        Effect.catchTag("NoMachine", (error) =>
          unplaced(spec, prefer, error.request.kind),
        ),
      );

      return yield* startOn(placement, spec, models, brief, coordinator, files);
    }, Effect.scoped);

    const briefFor = Effect.fnUntraced(function* (
      role: Role,
      coordinator: CoordinatorId,
    ) {
      if (role !== "coordinator") return workerNotes[role];

      return (yield* coordinators.brief({ coordinator })).text;
    });

    /** A start that passed over the top of its list records it as a move, so it goes back up. */
    const passedOver = Effect.fnUntraced(function* (
      id: SessionId,
      models: ReadonlyArray<Profile>,
      profile: Profile,
      position: number,
      refused: Exclude<Kind, "other"> | undefined,
    ) {
      const [first] = models;

      if (position === 0 || first === undefined) return;

      const cooled = yield* cooledNow();
      const row = yield* rowOf(id);

      const unsigned =
        row !== undefined &&
        (yield* signedOut.skipped(row.machine)).has(providerOf(first));

      const why =
        refused ??
        (cooled.has(modelOf(first)) ? "limit" : unsigned ? "auth" : "context");

      const now = yield* DateTime.now;

      yield* saveMoved(id, {
        from: first,
        to: profile,
        reason: why === "limit" || why === "context" ? why : "provider",
        ...(why === "auth" && { signedOut: true }),
        at: now,
        backAt:
          why === "auth"
            ? DateTime.addDuration(now, SignedOut.retryAfter)
            : yield* returnAt(models.slice(0, position)),
        ...(why === "blocked" && { blocked: true }),
      });
      yield* publish(id);
    });

    // ---- waiting starts ------------------------------------------------

    /**
     * The machine a waiting start names, only to hold its place: the one it
     * asked for, else one it's likely to go to, never `not`.
     */
    const placeholder = (
      spec: StartSpec,
      prefer: ReadonlyArray<MachineId>,
      known: ReadonlyArray<Machine>,
      not?: MachineId,
    ) =>
      spec.machine ??
      prefer.find((id) => id !== not && known.some((each) => each.id === id)) ??
      known.find(
        (each) =>
          each.id !== not &&
          each.connected &&
          (spec.runner === undefined ||
            each.capabilities.runners.includes(spec.runner)),
      )?.id;

    /** Stores a start nothing has room for, and answers with its waiting session. */
    const enqueue = Effect.fnUntraced(function* (
      spec: StartSpec,
      fileIds: ReadonlyArray<string> | undefined,
      owner: Owner,
      models: Models,
      prefer: ReadonlyArray<MachineId>,
      until: string,
    ) {
      // Only where it's likely to go: nothing counts a waiting start against it
      const machine = placeholder(spec, prefer, yield* machines.list());

      if (machine === undefined)
        return yield* noRunnerFor(spec.runner, undefined, prefer);

      const session: Session = {
        id: SessionId.make(yield* newId("wait")),
        title: spec.title,
        role: spec.role,
        owner,
        why: spec.why,
        until,
        profile: models[0],
        models,
        position: 0,
        machine,
        runner: spec.runner ?? "headless",
        directory: spec.directory ?? "",
        state: "waiting",
        startedAt: yield* DateTime.now,
        queued: true,
      };

      const at = DateTime.formatIso(session.startedAt);
      const files = fileIds === undefined ? null : encodeFileIds(fileIds);
      const limit = prefer.length > 0 ? encodeMachineIds(prefer) : null;

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* writeSession(session);
            yield* sql`INSERT INTO session_queued (session, spec, files, machines, at)
              VALUES (${session.id}, ${encodeSpec(spec)}, ${files}, ${limit}, ${at})`;
            // As any start has one, so it's never taken for a subagent
            yield* sql`INSERT INTO session_starts (key, session, at) VALUES (${session.id}, ${session.id}, ${at})`;
          }),
        )
        .pipe(Effect.orDie);

      yield* publish(session.id);

      const row = yield* requireRow(session.id).pipe(Effect.orDie);

      yield* note(
        `Queued ${spec.role} ${spec.title} for ${owner.coordinator}: ${until === waitingForRoom ? "every machine is busy" : until.replace("Waiting: ", "")}`,
        row,
        owner.flagged === undefined ? "info" : "warn",
      );

      return toSession(row);
    });

    /** Takes a waiting start off the queue and ends it; false when it had already launched or ended. */
    const cancelQueued = Effect.fnUntraced(function* (
      row: Row,
      ended: Ended,
    ): Effect.fn.Return<boolean> {
      const cancelled = yield* state.withPermits(1)(
        Effect.gen(function* () {
          if ((yield* rowOf(row.id))?.queued !== 1) return false;

          const at = yield* nowIso;

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`DELETE FROM session_queued WHERE session = ${row.id}`;
                yield* sql`UPDATE sessions SET state = 'ended', ended_at = ${at}, state_at = ${at}, queued = NULL WHERE id = ${row.id}`;
              }),
            )
            .pipe(Effect.orDie);

          return true;
        }),
      );

      if (cancelled) {
        noModelFor.delete(row.id);
        yield* holding.get(row.id) ?? Effect.void;
        yield* drainSoon;
        yield* markEnded(row, ended);
      }

      return cancelled;
    });

    /** Ends a waiting start that can never launch, and tells its coordinator. */
    const giveUp = Effect.fnUntraced(function* (row: Row, why: string) {
      if (
        !(yield* cancelQueued(row, {
          by: "upkeep",
          reason: `it couldn't start: ${why}`,
        }))
      )
        return;

      const coordinator = decodeCoordinatorId(row.owner_coordinator);
      const text = `Couldn't start ${row.role} ${row.title}, which was waiting for a machine: ${why}`;

      yield* warn(text, coordinator);
      yield* wakeCoordinator(coordinator, "worker", text);
    });

    /**
     * Who has a coordinator's work: itself until it's retired, then whoever it
     * was retired into. Nobody when that line ends with a retired one.
     */
    const heirOf = Effect.fnUntraced(function* (from: CoordinatorId) {
      const seen = new Set<CoordinatorId>();
      let next: CoordinatorId | undefined = from;

      while (next !== undefined && !seen.has(next)) {
        const found: Option.Option<Coordinator> = yield* coordinators
          .get({ coordinator: next })
          .pipe(Effect.option);

        if (Option.isNone(found) || found.value.state !== "retired")
          return { id: next, session: Option.getOrUndefined(found)?.session };

        seen.add(next);
        next = found.value.successor;
      }

      return undefined;
    });

    /**
     * Moves a waiting start of a retired coordinator to whoever has its work,
     * or ends it when nobody has. Gives the start as it now stands.
     */
    const handOn = Effect.fnUntraced(function* (row: Row) {
      const from = decodeCoordinatorId(row.owner_coordinator);
      const heir = yield* heirOf(from);

      if (heir === undefined) {
        yield* giveUp(row, `${from} was retired`);

        return undefined;
      }

      if (heir.id === from) return row;

      const { flagged: _flagged, parent, ...owner } = toOwner(row);
      const above = parent === undefined ? undefined : yield* rowOf(parent);
      // A start the retired coordinator asked for now answers to the heir's session

      const under =
        parent === undefined ||
        (above?.role === "coordinator" && above.owner_coordinator === from)
          ? heir.session
          : parent;

      const moved: Owner = {
        ...owner,
        coordinator: heir.id,
        ...(under !== undefined && { parent: under }),
      };

      yield* state.withPermits(1)(
        sql`UPDATE sessions SET owner = ${encodeJson(moved)}, owner_coordinator = ${heir.id}, parent = ${under ?? null} WHERE id = ${row.id} AND queued = 1`.pipe(
          Effect.orDie,
        ),
      );
      yield* publish(row.id);

      const after = yield* rowOf(row.id);

      if (after !== undefined)
        yield* note(`Moved ${row.title} to ${heir.id}`, after);

      return after;
    });

    /** Says on a waiting start whether it's being made on the machine it was given, or still waits. */
    const showQueued = Effect.fnUntraced(function* (
      id: string,
      shown: "starting" | "waiting",
      until: string,
      machine?: MachineId,
    ) {
      const at = yield* nowIso;

      yield* state.withPermits(1)(
        sql`UPDATE sessions SET state = ${shown}, state_at = ${at}, until = ${until}, machine = COALESCE(${machine ?? null}, machine) WHERE id = ${id} AND queued = 1`.pipe(
          Effect.orDie,
        ),
      );
      yield* publish(id);
    });

    /**
     * Launches one waiting start if a machine has room for it now; otherwise
     * leaves it waiting. `given` runs once it has a machine, which then takes
     * as long as it takes.
     */
    const startQueued = Effect.fnUntraced(function* (
      waiting: QueuedRow,
      given: Effect.Effect<void>,
    ) {
      const found = yield* rowOf(waiting.session);

      if (found === undefined || found.queued !== 1) {
        yield* sql`DELETE FROM session_queued WHERE session = ${waiting.session}`.pipe(
          Effect.orDie,
        );

        return;
      }

      // Its work may have finished while the server was down
      if (yield* endIfWorkDone(found)) return;

      const row = yield* handOn(found);

      if (row === undefined) return;

      const session = toSession(row);
      const { owner } = session;
      const coordinator = owner.coordinator;
      const models = session.models ?? [session.profile];
      const { parent: _asked, ...asked } = decodeSpec(waiting.spec);

      const { spec, prefer: listed } = yield* bounded(
        // A fresh coordinator session takes its waiting starts over
        owner.parent === undefined
          ? asked
          : Object.assign({}, asked, { parent: owner.parent }),
        coordinator,
      );

      const brief = yield* briefFor(session.role, coordinator).pipe(
        Effect.orDie,
      );

      const files = yield* attached(
        waiting.files === null ? undefined : decodeFileIds(waiting.files),
      );

      const known = yield* machines.list();
      const isKnown = (id: string) => known.some((each) => each.id === id);

      // An attempt cut short goes back to its machine, the only one that can tell it already started
      const under =
        waiting.attempt_machine !== null && isKnown(waiting.attempt_machine)
          ? MachineId.make(waiting.attempt_machine)
          : undefined;

      // A start limited to a list stays limited when that list is emptied
      const prefer =
        listed.length > 0 || waiting.machines === null
          ? listed
          : decodeMachineIds(waiting.machines);

      if (
        under === undefined &&
        spec.machine !== undefined &&
        !isKnown(spec.machine)
      )
        return yield* giveUp(row, `${spec.machine} has been forgotten`);

      if (under === undefined && prefer.length > 0 && !prefer.some(isKnown))
        return yield* giveUp(
          row,
          "every machine on its list has been forgotten",
        );

      if (listed.length > 0)
        yield* sql`UPDATE session_queued SET machines = ${encodeMachineIds(listed)} WHERE session = ${row.id}`.pipe(
          Effect.orDie,
        );

      const held = yield* limited(session.role, owner);

      const aim = yield* aimFor(
        spec,
        prefer,
        held,
        session.startedAt,
        coordinator,
      );

      const target =
        under === undefined
          ? aim
          : {
              spec: Object.assign({}, spec, { machine: under }),
              prefer: [],
              held: aim.held,
            };

      const placement = yield* placeStart(target, spec).pipe(Effect.result);

      if (Result.isFailure(placement)) {
        const until = yield* waitingOn(target, spec, session.startedAt);

        // One a restart cut short may still say it's starting
        if (until !== row.until || row.state !== "waiting")
          yield* showQueued(row.id, "waiting", until);

        return;
      }

      const { machine: placed, arrived } = placement.success;
      const name = (yield* machineNames)(placed);

      holding.set(row.id, arrived);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => holding.delete(row.id)),
      );
      yield* showQueued(row.id, "starting", `Starting on ${name}.`, placed);
      yield* given;

      const overdue = Effect.gen(function* () {
        yield* arrived;

        // Cancelled meanwhile
        if ((yield* rowOf(row.id))?.queued !== 1) return;

        yield* showQueued(
          row.id,
          "starting",
          `Starting on ${name}: no answer after ${Duration.toMinutes(answerWithin)} minutes.`,
        );
        yield* drainSoon;

        // Once, though a restart asks the machine again
        if (yield* claimKey(`unanswered:${row.id}`, row.id))
          yield* sayUnanswered(
            placed,
            session,
            coordinator,
            ", and no second one will be started. Cancel it if you no longer want it.",
          );
      });

      let saved = waiting.attempt_key;

      // Saved before the machine is asked, so a restart asks with the same one
      const keyFor = Effect.gen(function* () {
        const key = saved ?? (yield* newId("start"));

        saved = null;
        yield* sql`UPDATE session_queued SET attempt_key = ${key}, attempt_machine = ${placed} WHERE session = ${row.id}`.pipe(
          Effect.orDie,
        );

        return key;
      });

      const attempt = yield* launchOn(
        placed,
        yield* inHome(spec, session.owner, placed),
        models,
        brief,
        coordinator,
        files,
        keyFor,
        overdue,
      ).pipe(Effect.result);

      if (Result.isFailure(attempt)) {
        const { why } = attempt.failure;

        if (why === "refused")
          return yield* giveUp(row, `${placed} refused to start it`);

        if (why === "models") {
          yield* sql`UPDATE session_queued SET attempt_key = NULL, attempt_machine = NULL WHERE session = ${row.id}`.pipe(
            Effect.orDie,
          );

          if (!noModelFor.has(row.id)) {
            noModelFor.add(row.id);
            yield* warn(noModel(row.title), coordinator);
          }
        }

        yield* showQueued(
          row.id,
          "waiting",
          row.state === "waiting" && row.until !== null
            ? row.until
            : waitingForRoom,
          // Not the machine that failed it, unless it was asked for there
          placeholder(spec, prefer, known, placed),
        );

        return;
      }

      const { started, profile, position, refused } = attempt.success;
      const wished = yield* passedOnto(target, started.machine);
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);

      const successor = yield* state.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* rowOf(row.id);

          if (current?.queued !== 1) return undefined;

          const next: Session = {
            id: started.id,
            title: current.title,
            role: session.role,
            owner: toOwner(current),
            why: current.why,
            profile,
            models,
            position,
            machine: started.machine,
            runner: started.runner,
            directory: started.directory,
            state: started.state,
            startedAt: now,
            replaces: session.id,
            ...(wished !== undefined && { wished }),
          };

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* writeSession(next);
                yield* sql`DELETE FROM session_queued WHERE session = ${row.id}`;
                yield* sql`UPDATE sessions SET state = 'ended', ended_at = ${at}, state_at = ${at}, queued = NULL WHERE id = ${row.id}`;
                yield* moveWakes(row, started.id);
              }),
            )
            .pipe(Effect.orDie);

          return next;
        }),
      );

      yield* arrived;

      // Cancelled while the machine was starting it
      if (successor === undefined) {
        yield* viaWorker(placed, (worker) =>
          worker["worker.stopSession"]({ session: started.id }),
        ).pipe(Effect.ignore);
        yield* machines.release(placed);

        return;
      }

      noModelFor.delete(row.id);
      yield* publish(row.id);
      yield* publish(successor.id);
      yield* passedOver(successor.id, models, profile, position, refused);
      yield* deliverStored(successor.id);

      const minutes = Math.floor(
        (DateTime.toEpochMillis(now) -
          DateTime.toEpochMillis(session.startedAt)) /
          60_000,
      );

      const after = yield* requireRow(successor.id).pipe(Effect.orDie);

      const why = row.until?.startsWith("Waiting: ")
        ? `, ${row.until.replace("Waiting: ", "while ").replaceAll(" has ", " had ")}`
        : "";

      const elsewhere =
        wished === undefined
          ? ""
          : `. ${startedElsewhereText(wished, successor.machine, yield* machineNames)}`;

      yield* note(
        `Started ${session.role} ${after.title} on ${successor.machine} (waited ${minutes < 1 ? "under a minute" : `${minutes} min`}${why})${skipped(profile, position)}${elsewhere}`,
        after,
        successor.owner.flagged === undefined ? "info" : "warn",
      );

      if (successor.owner.flagged !== undefined) yield* holdUnowned(successor);
    }, Effect.scoped);

    /**
     * Gives every waiting start a machine has room for its place, oldest first;
     * neither one that must wait nor one its machine is slow to make holds up
     * those behind it.
     */
    const drainQueued: Effect.Effect<void> = draining.withPermits(1)(
      Effect.gen(function* () {
        const waiting =
          yield* sql<QueuedRow>`SELECT * FROM session_queued ORDER BY at, session`.pipe(
            Effect.orDie,
          );

        for (const each of waiting) {
          if (launching.has(each.session)) continue;

          const placed = yield* Deferred.make<void>();
          const given = Effect.asVoid(Deferred.succeed(placed, undefined));

          launching.add(each.session);
          yield* startQueued(each, given).pipe(
            logged(`starting ${each.session}`),
            Effect.ensuring(
              Effect.suspend(() => {
                launching.delete(each.session);

                return given;
              }),
            ),
            Effect.forkIn(scope),
          );
          yield* Deferred.await(placed);
        }
      }),
    );

    const anyQueued = sql`SELECT 1 FROM session_queued LIMIT 1`.pipe(
      Effect.orDie,
      Effect.map((rows) => rows.length > 0),
    );

    /** `start`, with files to go with the prompt. */
    const startWith = Effect.fnUntraced(function* (
      asked: StartSpec,
      fileIds: ReadonlyArray<string> | undefined,
      commit: Effect.Effect<boolean> = Effect.succeed(true),
    ) {
      const owner = yield* ownerForStart({
        role: asked.role,
        parent: asked.parent,
        work: asked.work,
        run: asked.run,
        coordinator: asked.coordinator,
        by: asked.by,
      });

      // Its plugin may link it before the start is recorded, so it has to carry the owner
      const spec =
        owner.flagged === undefined
          ? Object.assign({}, asked, { coordinator: owner.coordinator })
          : asked;

      const models = yield* profileFor(spec.role, owner);
      const brief = yield* briefFor(spec.role, owner.coordinator);
      const caller = yield* Effect.serviceOption(CurrentCaller);

      // Never held by a limit on agents: what the user starts from the dashboard, and what a worker starts, which is always a run's agent
      const held =
        !(
          Option.isSome(caller) &&
          (caller.value.scope === "dashboard" ||
            caller.value.scope === "worker")
        ) && (yield* limited(spec.role, owner));

      // A worker waits for a machine with room. A run's agent, and what's picked on the dashboard, goes to the machine it names however loaded it is
      const waits = spec.role !== "coordinator";

      const bound = yield* bounded(spec, owner.coordinator);
      const { prefer } = bound;

      const meant =
        Option.isSome(caller) &&
        (caller.value.scope === "dashboard" || caller.value.scope === "worker")
          ? { spec: bound.spec, prefer, held }
          : yield* aimFor(
              bound.spec,
              prefer,
              held,
              yield* DateTime.now,
              owner.coordinator,
            );

      const queuesFirst =
        meant.spec.machine === undefined
          ? waits
          : held &&
            (yield* machines.list()).find((each) => each.id === spec.machine)
              ?.placement.agents !== undefined;

      // Those already waiting go first; a caller that gives up doesn't cut their launch short
      if (queuesFirst && (yield* anyQueued))
        yield* Fiber.join(yield* drainQueued.pipe(Effect.forkIn(scope)));

      const files = yield* attached(fileIds);

      const placement = yield* placeOrWait(meant, waits, bound.spec).pipe(
        Effect.map(Option.some),
        Effect.catchTag("NoMachine", (error) =>
          waits && error.busy === true
            ? Effect.succeed(Option.none())
            : unplaced(bound.spec, prefer, error.request.kind),
        ),
      );

      if (Option.isNone(placement)) {
        return yield* enqueue(
          spec,
          fileIds,
          owner,
          models,
          prefer,
          yield* waitingOn(meant, bound.spec, yield* DateTime.now),
        );
      }

      const { machine: placed, arrived } = placement.value;

      const { started, profile, position, refused } = yield* startOn(
        placement.value,
        yield* inHome(bound.spec, owner, placed),
        models,
        brief,
        owner.coordinator,
        files,
      );

      const wished = yield* passedOnto(meant, started.machine);

      const session: Session = {
        id: started.id,
        title: spec.title,
        role: spec.role,
        owner,
        why: spec.why,
        profile,
        models,
        position,
        machine: started.machine,
        runner: started.runner,
        directory: started.directory,
        state: started.state,
        startedAt: yield* DateTime.now,
        ...(wished !== undefined && { wished }),
      };

      if (!(yield* commit)) {
        yield* discardLate(session);

        return yield* noRunner(session);
      }

      yield* insertSession(session);
      yield* arrived;
      yield* passedOver(session.id, models, profile, position, refused);

      const row = yield* requireRow(session.id).pipe(Effect.orDie);

      const elsewhere =
        wished === undefined
          ? undefined
          : startedElsewhereText(wished, session.machine, yield* machineNames);

      yield* note(
        `Started ${spec.role} ${spec.title} for ${owner.coordinator}: ${spec.why}${skipped(profile, position)}${elsewhere === undefined ? "" : `. ${elsewhere}`}`,
        row,
        owner.flagged === undefined ? "info" : "warn",
      );

      if (owner.flagged !== undefined) yield* holdUnowned(session);

      return hinted(toSession(row), elsewhere);
    }, Effect.scoped);

    /** A start's uploads, bound to it so they last as long as it waits: an unbound one goes after an hour. */
    const takeFiles = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
      const caller = yield* Effect.serviceOption(CurrentCaller);

      if (Option.isNone(caller))
        return yield* new NotDelivered({
          refused: "no-file",
          message: "Only someone who uploaded them can send files with a start",
        });

      const thread = uploadThread(caller.value);

      yield* requestFiles.bind({
        thread,
        to: yield* newId("start"),
        files: ids,
        moveTo: thread,
      });

      return ids;
    });

    const start = Effect.fn("Sessions.start")(function* (input: StartSpec) {
      const { files, ...spec } = input;

      return yield* startWith(
        spec,
        files === undefined || files.length === 0
          ? undefined
          : yield* takeFiles(files),
      );
    });

    const subagentModels = Effect.fn("Sessions.subagentModels")(function* (
      input: SubagentModels,
    ) {
      const parent = yield* rowOf(input.parent);
      const owner = parent === undefined ? undefined : toOwner(parent);

      // General holds what nothing owns
      const models = yield* profileFor(input.role, subagentOwner(owner));

      const cooled = yield* cooledNow();

      const unsigned =
        parent === undefined
          ? new Set<string>()
          : yield* signedOut.skipped(parent.machine);

      return models.filter(
        (each) => !cooled.has(modelOf(each)) && !unsigned.has(providerOf(each)),
      );
    });

    const link = Effect.fn("Sessions.link")(function* (input: Link) {
      const caller = yield* Effect.serviceOption(CurrentCaller);

      if (
        Option.isSome(caller) &&
        caller.value.scope === "worker" &&
        caller.value.machine !== input.machine
      )
        return yield* new LinkFailed({
          session: input.session,
          reason: "conflict",
          message: `This worker is for ${caller.value.machine ?? "another machine"}, not ${input.machine}`,
        });

      const role = input.role ?? "builder";

      const chosen = yield* chooseFor({
        role,
        parent: input.parent,
        work: input.work,
        coordinator: input.coordinator,
        repo: input.repo,
      });

      const known = yield* rowOf(input.session);

      if (Result.isFailure(chosen)) {
        return yield* new LinkFailed({
          session: input.session,
          reason: chosen.failure,
          message: refusalText[chosen.failure],
        });
      }

      const owner = chosen.success;

      if (known !== undefined) {
        if (ownerKey(toOwner(known)) === ownerKey(owner))
          return toSession(known);

        // The unowned placeholder stands in for nobody, so a real owner replaces it
        if (
          toOwner(known).flagged !== undefined &&
          owner.flagged === undefined
        ) {
          yield* sql`UPDATE sessions SET owner = ${encodeJson(owner)}, owner_coordinator = ${owner.coordinator},
            owner_work = ${owner.work ?? null}, parent = ${owner.parent ?? null} WHERE id = ${input.session}`.pipe(
            Effect.orDie,
          );
          yield* publish(input.session);
          yield* withdrawUnowned(known);

          const claimed = yield* requireRow(input.session).pipe(Effect.orDie);

          yield* note(
            `Moved ${claimed.title} to ${owner.coordinator}`,
            claimed,
          );

          return toSession(claimed);
        }

        return yield* new LinkFailed({
          session: input.session,
          reason: "conflict",
          message: refusalText.conflict,
        });
      }

      const session: Session = {
        id: input.session,
        title: input.title ?? folderTitle(input.directory),
        role,
        owner,
        why: input.why ?? linkedWhy,
        profile: input.profile ?? Profile.make(unknownProfile),
        machine: input.machine,
        runner: input.runner,
        directory: input.directory,
        state: "running",
        startedAt: yield* DateTime.now,
      };

      yield* insertSession(session);

      if (input.named === true)
        yield* sql`UPDATE sessions SET picked = 1 WHERE id = ${session.id}`.pipe(
          Effect.orDie,
        );

      const row = yield* requireRow(session.id).pipe(Effect.orDie);

      // Placed by its folder: the row says which coordinator and why
      const byRepo =
        input.parent === undefined &&
        input.work === undefined &&
        input.coordinator === undefined &&
        owner.flagged === undefined;

      const linked = byRepo
        ? `Linked ${role} ${session.title} for ${yield* coordinators
            .get({ coordinator: owner.coordinator })
            .pipe(
              Effect.map((found) => found.name),
              Effect.catchTag("CoordinatorNotFound", () =>
                Effect.succeed(owner.coordinator),
              ),
            )}: its folder is ${input.repo}`
        : `Linked ${role} ${session.title} for ${owner.coordinator}: ${session.why}`;

      yield* note(linked, row, owner.flagged === undefined ? "info" : "warn");

      if (owner.flagged !== undefined) yield* holdUnowned(session);

      return toSession(row);
    });

    /** What a coordinator's session is called: its name as it is now. */
    const coordinatorTitle = (coordinator: CoordinatorId) =>
      coordinators.get({ coordinator }).pipe(
        Effect.map((found) => `Coordinator: ${found.name}`),
        Effect.catchTag("CoordinatorNotFound", () =>
          Effect.succeed(`Coordinator: ${coordinator}`),
        ),
      );

    const freshFrom = Effect.fnUntraced(function* (
      input: Fresh,
      attach: boolean,
      fileIds?: ReadonlyArray<string>,
      commit: Effect.Effect<boolean> = Effect.succeed(true),
    ) {
      const old = yield* requireRow(input.session);

      yield* launched(old);

      // A successor started now would work beside the one that's leaving
      if (old.state !== "ended" && (yield* keptBack(old)))
        return yield* noRunner(old);

      const session = toSession(old);
      const { owner } = session;
      const coordinator = owner.coordinator;

      // A coordinator may have a new name since; a title the user gave stays
      const title =
        session.role === "coordinator" &&
        session.title.startsWith("Coordinator: ")
          ? yield* coordinatorTitle(coordinator)
          : session.title;

      const models = yield* profileFor(session.role, owner);

      const brief = yield* briefFor(session.role, coordinator).pipe(
        Effect.catchTag("CoordinatorNotFound", Effect.die),
      );

      const spec: StartSpec = {
        title,
        role: session.role,
        why: session.why,
        prompt: input.handover,
        ...(owner.parent !== undefined && { parent: owner.parent }),
        ...(owner.work !== undefined && { work: owner.work }),
        ...(owner.run !== undefined && { run: owner.run }),
        ...(session.role === "coordinator" && { coordinator }),
        machine: session.machine,
        runner: session.runner,
        directory: session.directory,
      };

      const { started, profile, position, refused } = yield* launch(
        spec,
        models,
        brief,
        coordinator,
        fileIds,
      );

      const successor: Session = {
        id: started.id,
        title,
        role: session.role,
        owner,
        why: session.why,
        profile,
        models,
        position,
        machine: started.machine,
        runner: started.runner,
        directory: started.directory,
        state: started.state,
        startedAt: yield* DateTime.now,
      };

      if (!(yield* commit)) {
        yield* discardLate(successor);

        return yield* noRunner(old);
      }

      yield* insertSession(
        Object.assign({}, successor, { replaces: session.id }),
      );
      yield* passedOver(successor.id, models, profile, position, refused);

      const unheard = yield* unread(old);

      yield* state.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const at = yield* nowIso;

              const ended =
                old.role === "coordinator" ? startedFresh : itselfStartedFresh;

              yield* sql`UPDATE sessions SET state = 'ended', ended_at = ${at}, state_at = ${at}, ended = ${encodeJson(ended)} WHERE id = ${old.id} AND state != 'ended'`;
              yield* requeue(old, unheard);
              yield* moveWakes(old, successor.id);
            }),
          )
          .pipe(Effect.orDie),
      );

      yield* publish(old.id);

      const replaced = yield* rowOf(old.id);

      if (replaced !== undefined) yield* unstop(replaced);

      const row = yield* requireRow(successor.id).pipe(Effect.orDie);

      yield* note(
        `Started a fresh ${session.role} session for ${title}, replacing ${old.id}${skipped(profile, position)}`,
        row,
      );

      if (attach && session.role === "coordinator")
        yield* coordinators
          .attachSession({ coordinator, session: successor.id })
          .pipe(Effect.catchTag("CoordinatorNotFound", () => Effect.void));

      return toSession(row);
    });

    const fresh = Effect.fn("Sessions.fresh")((input: Fresh) =>
      freshFrom(input, true),
    );

    /**
     * After a coordinator's fresh session is attached: the workers started
     * under the old session that are still live report to the new one. What it
     * answers with then archives the coordinator's idle sessions: workers
     * whose work is done or that have none, and idle subagents. An idle worker
     * on work still open keeps its context, and a session with something
     * running below it, or that the user is talking to, stays. The old session was ended when the new one
     * began; it's archived in OpenCode too, unless a subagent is still running
     * under it.
     */
    const settleFresh = Effect.fnUntraced(function* (input: {
      readonly replaced: SessionId;
      readonly successor: SessionId;
    }) {
      const old = yield* rowOf(input.replaced);

      if (old === undefined) return Effect.void;

      const workers =
        yield* sql<Row>`SELECT * FROM sessions WHERE parent = ${old.id} AND state != 'ended'
        AND id IN (SELECT session FROM session_starts WHERE session IS NOT NULL)`.pipe(
          Effect.orDie,
        );

      for (const worker of workers) {
        yield* sql`UPDATE sessions SET parent = ${input.successor}, owner = json_set(owner, '$.parent', ${input.successor}) WHERE id = ${worker.id}`.pipe(
          Effect.orDie,
        );
        yield* publish(worker.id);
      }

      // Listed now, so none started after the fresh start is among them
      const idle =
        yield* sql<Row>`SELECT * FROM sessions WHERE owner_coordinator = ${old.owner_coordinator}
        AND state = 'idle' AND role != 'coordinator' AND owner_run IS NULL ORDER BY started_at, id`.pipe(
          Effect.orDie,
        );

      return archiveReplaced(old, input.successor, idle);
    });

    /** Whether `archiving` ended within its time; when not, the Log says so. */
    const inTime = <E, R>(row: Row, archiving: Effect.Effect<void, E, R>) =>
      archiving.pipe(
        Effect.timeoutOption(archiveLimit),
        Effect.tap((done) =>
          Option.isNone(done)
            ? note(
                `Couldn't archive ${row.title} (${row.id}) within a minute`,
                row,
                "warn",
              )
            : Effect.void,
        ),
        Effect.map(Option.isSome),
      );

    const stopInOpenCode = (row: Row) =>
      viaWorker(row.machine, (worker) =>
        worker["worker.stopSession"]({ session: decodeSessionId(row.id) }),
      ).pipe(Effect.ignore);

    const archiveReplaced = Effect.fnUntraced(function* (
      old: Row,
      successor: SessionId,
      idle: ReadonlyArray<Row>,
    ) {
      for (const row of idle) {
        if (row.owner_work !== null) {
          const found = yield* works
            .get({ work: decodeWorkId(row.owner_work) })
            .pipe(Effect.option);

          if (Option.isSome(found) && found.value.state !== "done") continue;
        }

        if (yield* busyBelow(row.id, true)) continue;

        // Archiving the ones before it takes long enough for it to be woken, and
        // one with a message it hasn't taken yet still reads as idle
        if (
          (yield* rowOf(row.id))?.state !== "idle" ||
          (yield* wakesOf(row.id)).length > 0 ||
          (yield* talkingWith(row.id))
        )
          continue;

        yield* inTime(
          row,
          endTree(decodeSessionId(row.id), startedFresh).pipe(
            Effect.catchTag("SessionNotFound", () => Effect.void),
          ),
        );
      }

      if (yield* busyBelow(old.id, true))
        return yield* note(
          `Left ${old.title} unarchived: a subagent is still running under it`,
          old,
          "warn",
        );

      if (yield* inTime(old, stopInOpenCode(old)))
        yield* note(`Archived ${old.title}, replaced by ${successor}`, old);
    });

    /**
     * A session launched after its fresh start gave up is kept as ended,
     * replacing nothing, so nothing takes it for the coordinator's session, and
     * then archived.
     */
    const discardLate = Effect.fnUntraced(function* (session: Session) {
      const ended = {
        state: "ended" as const,
        endedAt: yield* DateTime.now,
        ended: {
          by: "upkeep" as const,
          reason: "it started after its fresh start gave up",
        },
      };

      yield* insertSession(Object.assign({}, session, ended));

      const row = yield* requireRow(session.id).pipe(Effect.orDie);

      if (yield* inTime(row, stopInOpenCode(row)))
        yield* note(
          `Archived ${row.title} (${row.id}), which started after its fresh start had given up`,
          row,
          "warn",
        );
    });

    // ---- reading --------------------------------------------------------

    const get = Effect.fn("Sessions.get")(function* (input: SessionRef) {
      const row = yield* requireRow(input.session);
      const [session = toSession(row)] = yield* attach([row]);

      return session;
    });

    const list = Effect.fn("Sessions.list")(function* (input: SessionFilter) {
      if (input.states?.length === 0) return [];

      const conditions = [
        ...(input.coordinator === undefined
          ? []
          : [sql`owner_coordinator = ${input.coordinator}`]),
        ...(input.work === undefined ? [] : [sql`owner_work = ${input.work}`]),
        ...(input.machine === undefined
          ? []
          : // A waiting start is on no machine yet, whatever its row names
            [sql`machine = ${input.machine}`, sql`queued IS NULL`]),
        ...(input.states === undefined ? [] : [sql.in("state", input.states)]),
        ...(input.flagged === undefined
          ? []
          : [
              input.flagged
                ? sql`json_extract(owner, '$.flagged') = 'unowned'`
                : sql`json_extract(owner, '$.flagged') IS NULL`,
            ]),
        ...(input.run === undefined ? [] : [sql`owner_run = ${input.run}`]),
        ...(input.replaces === undefined
          ? []
          : [sql`replaces = ${input.replaces}`]),
        ...(input.since === undefined
          ? []
          : [
              sql`(state != 'ended' OR ended_at IS NULL OR ended_at >= ${DateTime.formatIso(input.since)})`,
            ]),
      ];

      const rows =
        yield* sql<Row>`SELECT * FROM sessions WHERE ${sql.and(conditions)}
        ORDER BY started_at DESC, id DESC`.pipe(Effect.orDie);

      return yield* attach(rows);
    });

    const ownerOf = Effect.fn("Sessions.ownerOf")(function* (
      input: SessionRef,
    ) {
      return toOwner(yield* requireRow(input.session));
    });

    const search = Effect.fn("Sessions.search")(function* (input: SearchQuery) {
      const match = wordsOf(input.text);

      if (match === "") return [];

      const limit = Math.min(50, Math.max(1, input.limit));

      const rows =
        input.coordinator === undefined
          ? yield* sql<Row>`SELECT s.* FROM sessions_search JOIN sessions s ON s.id = sessions_search.id
              WHERE sessions_search MATCH ${match}
              ORDER BY s.started_at DESC, s.id DESC LIMIT ${limit}`
          : yield* sql<Row>`SELECT s.* FROM sessions_search JOIN sessions s ON s.id = sessions_search.id
              WHERE sessions_search MATCH ${match} AND s.owner_coordinator = ${input.coordinator}
              ORDER BY s.started_at DESC, s.id DESC LIMIT ${limit}`;

      return yield* described(rows);
    }, Effect.orDie);

    // ---- compaction and the end -----------------------------------------

    const compact = Effect.fn("Sessions.compact")(function* (
      input: SessionRef,
    ) {
      const row = yield* requireRow(input.session);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      yield* launched(row);

      // Refused while it's leaving, as messages are kept
      if (yield* keptBack(row)) return yield* noRunner(row);

      const known = yield* machines
        .get({ machine: MachineId.make(row.machine) })
        .pipe(
          Effect.map(() => true),
          Effect.catchTag("MachineNotFound", () => Effect.succeed(false)),
        );

      if (!known) return yield* noRunner(row);

      const done = yield* viaWorker(row.machine, (worker) =>
        worker["worker.compact"]({ session: input.session }),
      ).pipe(Effect.result);

      if (Result.isFailure(done)) {
        if (Predicate.isTagged(done.failure, "NotRunningHere")) {
          yield* markEnded(row);

          return yield* new SessionEnded({ session: input.session });
        }

        return yield* noRunner(row);
      }

      const at = yield* nowIso;

      yield* sql`UPDATE sessions SET state = 'compacting', compacted_at = ${at}, state_at = ${at} WHERE id = ${row.id}`.pipe(
        Effect.orDie,
      );
      yield* publish(row.id);
      yield* note(`Compacting ${row.title}`, row, "info", false);
    });

    /**
     * The sessions OpenCode made under this one, and under those, deepest
     * first: its subagents, which the plugin linked. A session `start` made has
     * a `session_starts` row, and is separate work a coordinator owns, so it
     * is never one of them, whoever its parent is.
     */
    const subagentsOf = Effect.fnUntraced(function* (root: Row) {
      const found: Array<Row> = [];
      const seen = new Set([root.id]);
      let level = [root];

      while (level.length > 0) {
        const next: Array<Row> = [];

        for (const parent of level) {
          const children = yield* sql<Row>`SELECT * FROM sessions
            WHERE parent = ${parent.id} AND state != 'ended'
              AND NOT EXISTS (SELECT 1 FROM session_starts WHERE session_starts.session = sessions.id)
            ORDER BY started_at, id`.pipe(Effect.orDie);

          for (const child of children) {
            if (seen.has(child.id)) continue;

            seen.add(child.id);
            next.push(child);
          }
        }

        found.push(...next);
        level = next;
      }

      return found.toReversed();
    });

    /** Whether Upkeep started it. One that was only linked wasn't, and neither were its subagents. */
    const startedHere = Effect.fnUntraced(function* (row: Row) {
      let current: Row | undefined = row;
      const seen = new Set<string>();

      while (current !== undefined && !seen.has(current.id)) {
        if (current.why === linkedWhy) return false;

        // A subagent OpenCode made is linked as it starts: its parent's row says
        if (current.parent === null || !current.why.endsWith(" subagent"))
          return true;

        seen.add(current.id);
        current = yield* rowOf(decodeSessionId(current.parent));
      }

      return false;
    });

    const endOne = Effect.fnUntraced(function* (
      row: Row,
      ended: Ended,
      notable: boolean,
      // Where what it left running is gathered, when that was asked for
      left?: Map<string, LeftRunning>,
    ): Effect.fn.Return<void> {
      if (row.state === "ended") return;

      const data = { session: row.id, ended };

      if (row.queued === 1) {
        if (yield* cancelQueued(row, ended)) {
          yield* note(
            `Cancelled waiting start for ${row.role} ${row.title}: ${endedWords(ended)}`,
            row,
            "info",
            notable,
            data,
          );

          return;
        }

        // It launched while this waited, so what it became ends
        const successor = yield* liveSuccessor(row);

        if (successor !== undefined)
          yield* endOne(successor, ended, notable, left);

        return;
      }

      // One Upkeep didn't start is the user's own: what it runs isn't looked at
      const asks = left !== undefined && (yield* startedHere(row));

      const named = yield* viaWorker(row.machine, (worker) =>
        worker["worker.stopSession"]({
          session: decodeSessionId(row.id),
          ...(asks && { leftRunning: true }),
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));

      if ((named?.length ?? 0) > 0) {
        const machine =
          (yield* machines.list()).find((each) => each.id === row.machine)
            ?.name ?? row.machine;

        for (const command of named ?? [])
          left?.set(command.group, { ...command, machine });
      }

      yield* markEnded(row, ended);
      yield* note(
        `Ended ${row.role} ${row.title}: ${endedWords(ended)}`,
        row,
        "info",
        notable,
        data,
      );
    });

    /** The session a ref means: a waiting start's id means what it became. */
    const meant = Effect.fnUntraced(function* (id: SessionId) {
      const asked = yield* requireRow(id);

      return waitingStart(asked.id) && asked.state === "ended"
        ? ((yield* liveSuccessor(asked)) ?? asked)
        : asked;
    });

    /** A message of the user's to an agent after this is still being talked over. */
    const talkingSince = Effect.map(DateTime.now, (now) =>
      DateTime.formatIso(DateTime.subtractDuration(now, talkingFor)),
    );

    /** Whether the user is talking to it, so Upkeep leaves it alone for now. */
    const talkingWith = Effect.fnUntraced(function* (id: string) {
      const last = yield* words.lastAt(id);

      return last !== undefined && last > (yield* talkingSince);
    });

    // A session's subagents go with it, deepest first, as archiving it always did
    const endTree = Effect.fnUntraced(function* (
      id: SessionId,
      ended: Ended,
      left?: Map<string, LeftRunning>,
    ) {
      const row = yield* meant(id);

      for (const subagent of yield* subagentsOf(row))
        yield* endOne(subagent, ended, false, left);

      yield* endOne(row, ended, true, left);
    });

    const end = Effect.fn("Sessions.end")(function* (
      input: Pick<EndSession, "session" | "leftRunning">,
      ended: Ended = { by: "user" },
    ) {
      if (ended.by === "agent") {
        const row = yield* meant(input.session);
        const since = yield* talkingSince;

        const waiting =
          row.state === "ended"
            ? []
            : (yield* words.unanswered(row.id)).filter(
                (said) => said.at > since,
              );

        if (waiting.length > 0)
          return yield* new UserUnanswered({
            session: input.session,
            message: [
              `${row.title} isn't ended: the user wrote to it and hasn't had an answer yet. The user's words:`,
              ...waiting.map((said) => `To ${said.title}: "${said.text}"`),
              "Leave it to answer.",
            ].join("\n"),
          });
      }

      const left =
        input.leftRunning === true ? new Map<string, LeftRunning>() : undefined;

      yield* endTree(input.session, ended, left);

      return left === undefined || left.size === 0
        ? undefined
        : { leftRunning: [...left.values()] };
    });

    const leftDid = {
      stopped: "Stopped",
      slowed: "Slowed to the lowest priority",
      resumed: "Resumed",
      left: "Left alone",
      asked: "To look at",
    } as const;

    /**
     * One Log row for each thing said of a left-over. One to look at also
     * answers with its coordinator's session and what to tell it.
     */
    const reportLeft = Effect.fnUntraced(function* (
      machine: MachineId,
      name: string,
      report: LeftReport,
    ) {
      // A browser nothing says the owner of has no session
      const row =
        report.session === undefined ? undefined : yield* rowOf(report.session);

      if (report.session !== undefined && row === undefined) return undefined;

      const size = (bytes: number) =>
        bytes >= 1024 ** 3
          ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
          : `${Math.round(bytes / 1024 ** 2)} MB`;

      const used = [
        report.processor === undefined
          ? undefined
          : `used ${usedTime(report.processor)} of processor`,
        report.memory === undefined
          ? undefined
          : `${report.outcome === "asked" ? "holds" : "held at most"} ${size(report.memory)} of memory`,
      ].filter((part) => part !== undefined);

      const facts = [
        report.why,
        used.length === 0 ? undefined : `It ${used.join(" and ")}.`,
        report.output === undefined
          ? undefined
          : `Its output is in ${report.output}.`,
      ]
        .filter((part) => part !== undefined)
        .join(" ");

      const coordinator =
        row === undefined
          ? undefined
          : decodeCoordinatorId(row.owner_coordinator);

      const what =
        row === undefined
          ? `a browser with no known owner on ${name}`
          : `a command left by ${row.title} on ${name}`;

      yield* log.append({
        kind: row === undefined ? "system" : "session",
        text: `${leftDid[report.outcome]}: ${what}: ${report.command}. ${facts}`,
        notable: false,
        level: "info",
        ...(coordinator !== undefined && { coordinator }),
        ...(row !== undefined && { session: decodeSessionId(row.id) }),
        key: `left:${machine}:${report.group}:${report.invocation ?? ""}:${report.outcome}`,
        data: {
          leftRunning: {
            machine,
            group: report.group,
            outcome: report.outcome,
            command: report.command,
            session: report.session ?? null,
            processor: report.processor ?? null,
            memory: report.memory ?? null,
            output: report.output ?? null,
          },
        },
      });

      if (report.outcome !== "asked") return undefined;

      if (row === undefined || coordinator === undefined) return undefined;

      // A sleeping coordinator is asked on the session it left, which wakes it
      const asked =
        (yield* liveSessionOf(coordinator))?.id ??
        ((yield* isAsleep(coordinator))
          ? yield* currentSessionOf(coordinator)
          : undefined);

      if (asked === undefined) return undefined;

      // Sent again when its answer is lost, so each command is asked about once
      if (
        report.invocation !== undefined &&
        !(yield* claimKey(
          `left-asked:${machine}:${report.group}:${report.invocation}`,
          row.id,
        ))
      )
        return undefined;

      return {
        session: asked,
        words: [
          `- ${row.title} (${row.id}) left this on ${name}: ${report.command}`,
          `  ${facts}`,
          // A worker from before gives no InvocationID, and can't stop one either
          ...(report.invocation === undefined
            ? []
            : [
                `  To stop it: upkeep_sessions_stopLeft ${encodeStop({ machine: name, group: report.group, invocation: report.invocation, reason: "<why>" })}`,
              ]),
        ].join("\n"),
      };
    });

    const leftOvers = Effect.fn("Sessions.leftOvers")(function* (
      input: LeftOvers,
    ) {
      const machine = (yield* machines.list()).find(
        (each) => each.id === input.machine,
      );

      const agents: Array<LeftAnswer["agents"][number]> = [];

      for (const session of input.sessions) {
        const row = yield* rowOf(session);

        if (row === undefined) continue;

        const started = yield* startedHere(row);

        // One a fresh session replaced, moved or waiting to carry on hasn't
        // ended, even once what took over has
        const over =
          started &&
          row.state === "ended" &&
          row.machine === input.machine &&
          (yield* latestSuccessor(row)).id === row.id &&
          !(
            row.role === "coordinator" &&
            (yield* liveSessionOf(
              decodeCoordinatorId(row.owner_coordinator),
            )) !== undefined
          );

        agents.push({
          session,
          ...(started && { started }),
          ...(over &&
            row.ended_at !== null && {
              endedAt: DateTime.makeUnsafe(row.ended_at),
            }),
        });
      }

      const name = machine?.name ?? input.machine;

      for (const report of input.reports)
        yield* reportLeft(input.machine, name, report);

      // One message to a coordinator for all of its commands found together
      const toAsk = new Map<string, Array<string>>();

      for (const report of input.asks ?? []) {
        const ask = yield* reportLeft(input.machine, name, report);

        if (ask !== undefined)
          toAsk.set(ask.session, [
            ...(toAsk.get(ask.session) ?? []),
            ask.words,
          ]);
      }

      for (const [session, words] of toAsk)
        yield* wake({
          session: decodeSessionId(session),
          reason: "check",
          message: [
            "Your ended agents left these running. Nothing has been done to them, and with no answer nothing will be. Look at each, and stop what isn't needed any more.",
            ...words,
          ].join("\n\n"),
        }).pipe(logged("asking about commands left running"));

      for (const each of input.long ?? []) {
        const asked = yield* rowOf(each.session);

        const of = each.of === undefined ? undefined : yield* rowOf(each.of);

        const theirs = of ?? asked;

        if (
          asked === undefined ||
          theirs === undefined ||
          !(yield* startedHere(asked)) ||
          !(yield* startedHere(theirs))
        )
          continue;

        if (
          each.group !== undefined &&
          each.invocation !== undefined &&
          !(yield* claimKey(
            `left-long:${input.machine}:${each.group}:${each.invocation}`,
            theirs.id,
          ))
        )
          continue;

        const used =
          each.processor >= 3600 && each.processor < 5400
            ? "an hour"
            : usedTime(each.processor);

        const whose =
          of === undefined
            ? "Your command"
            : `A command your subagent ${of.title} started`;

        // A working agent is only asked: its command is never slowed or stopped
        yield* wake({
          session: each.session,
          reason: "check",
          message: `${whose} on ${name} has used ${used} of processor: ${each.command}. Still needed? Without an answer nothing happens: it keeps running.`,
        }).pipe(logged("asking about a long command"));
      }

      return {
        limits:
          (yield* infra.settings()).loadLimits?.leftRunning ??
          defaultLeftLimits,
        // A worker from before it reads it
        full: false,
        asks: true,
        agents,
      };
    });

    const stopLeft = Effect.fn("Sessions.stopLeft")(function* (
      input: Omit<StopLeft, "by">,
      who: Ended,
    ) {
      const refused = (message: string) => new LeftNotStopped({ message });

      const machine = (yield* machines.list()).find(
        (each) => each.id === input.machine || each.name === input.machine,
      );

      if (machine === undefined)
        return yield* refused(`No machine goes by ${input.machine}.`);

      const name = machine.name ?? machine.id;

      const done = yield* viaNewerWorker(
        machine.id,
        "stop a left command",
        (worker) =>
          worker["worker.stopLeft"]({
            group: input.group,
            invocation: input.invocation,
          }),
      ).pipe(
        Effect.catchTags({
          WorkerOutdated: () =>
            refused(
              `${name}'s worker is an older version that can't do this yet. It updates itself within a few minutes: ask again then.`,
            ),
          MachineGone: () => refused(`${name} isn't connected.`),
          RpcClientError: () =>
            refused(
              `The link to ${name} dropped before it answered. Ask again to see whether it's gone.`,
            ),
        }),
      );

      if (done.refused !== undefined) return yield* refused(done.refused);

      const row =
        done.session === undefined ? undefined : yield* rowOf(done.session);

      const command = done.command ?? input.group;
      const forced = done.forced === true;
      const by = who.by === "user" ? "you" : (who.name ?? "an agent");

      yield* log.append({
        kind: "session",
        text: `Stopped by ${by}: a command left by ${row?.title ?? "an ended agent"} on ${name}: ${command}. Why: ${input.reason}${forced ? ". It didn't end when asked, so it was forced." : ""}`,
        notable: false,
        level: "info",
        ...(row !== undefined && {
          coordinator: decodeCoordinatorId(row.owner_coordinator),
          session: decodeSessionId(row.id),
        }),
        // Two stops of one at once are one stop
        key: `left-stopped:${machine.id}:${input.group}:${input.invocation}`,
        data: {
          leftRunning: {
            machine: machine.id,
            group: input.group,
            outcome: "stopped",
            command,
            session: done.session ?? null,
            by: who.by === "agent" ? (who.session ?? null) : null,
            reason: input.reason,
          },
        },
      });

      return { command, forced };
    });

    // Stops the turn through the worker's `interruptSession` and leaves the
    // session open: a running one is idle at once, rather than at the next look
    const interrupt = Effect.fn("Sessions.interrupt")(function* (
      input: SessionRef,
    ) {
      const row = yield* requireRow(input.session);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      yield* launched(row);

      const done = yield* viaWorker(row.machine, (worker) =>
        worker["worker.interruptSession"]({ session: input.session }),
      ).pipe(Effect.result);

      if (Result.isFailure(done)) {
        if (Predicate.isTagged(done.failure, "NotRunningHere")) {
          yield* markEnded(row);

          return yield* new SessionEnded({ session: input.session });
        }

        return yield* noRunner(row);
      }

      if (row.state === "running") {
        const at = yield* nowIso;

        yield* sql`UPDATE sessions SET state = 'idle', activity = NULL, state_at = ${at} WHERE id = ${row.id} AND state = 'running'`.pipe(
          Effect.orDie,
        );
        yield* publish(row.id);
      }

      yield* note(`Stopped the turn on ${row.title}`, row, "info", false);
    });

    // Renames through the worker first, so OpenCode and the marking the relay
    // puts titles back from change together; the store follows in one step
    const rename = Effect.fn("Sessions.rename")(function* (input: Rename) {
      const row = yield* requireRow(input.session);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      yield* launched(row);

      const done = yield* viaWorker(row.machine, (worker) =>
        worker["worker.renameSession"]({
          session: input.session,
          title: input.title,
        }),
      ).pipe(Effect.result);

      if (Result.isFailure(done)) {
        if (Predicate.isTagged(done.failure, "NotRunningHere")) {
          yield* markEnded(row);

          return yield* new SessionEnded({ session: input.session });
        }

        return yield* noRunner(row);
      }

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE sessions SET title = ${input.title} WHERE id = ${row.id}`;
            yield* sql`DELETE FROM sessions_search WHERE id = ${row.id}`;
            yield* sql`INSERT INTO sessions_search (title, why, id) VALUES (${input.title}, ${row.why}, ${row.id})`;
          }),
        )
        .pipe(Effect.orDie);

      const after = yield* requireRow(input.session);

      yield* publish(after.id);
      yield* renameUnowned(after);
      yield* note(`Renamed ${row.title} to ${input.title}`, row, "info", false);

      return toSession(after);
    });

    // ---- models ---------------------------------------------------------

    /**
     * Calls a method an older worker may not have: one that predates it is
     * `WorkerOutdated`, anything else fails as `viaWorker` does.
     */
    const viaNewerWorker = <A, E extends { readonly _tag: string }>(
      machine: string,
      doing: string,
      call: (
        client: WorkerClient,
      ) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
    ): Effect.Effect<
      A,
      E | RpcClientError.RpcClientError | MachineGone | WorkerOutdated
    > =>
      viaWorker(machine, call).pipe(
        Effect.catchCause(
          (
            cause,
          ): Effect.Effect<
            never,
            E | RpcClientError.RpcClientError | MachineGone | WorkerOutdated
          > =>
            lacksMethod(cause)
              ? Effect.fail(
                  new WorkerOutdated({
                    machine: MachineId.make(machine),
                    message: `${machine}'s worker needs updating before it can ${doing}.`,
                  }),
                )
              : Effect.failCause(cause),
        ),
      );

    // Reads from a session's machine, or one named; what the worker can't
    // answer is the machine not being reachable, as a rename's is
    const models = Effect.fn("Sessions.models")(function* (input: ModelSource) {
      const { row, machine } =
        "session" in input
          ? yield* requireRow(input.session).pipe(
              Effect.map((found) => ({ row: found, machine: found.machine })),
            )
          : { row: undefined, machine: input.machine };

      if (row?.state === "ended")
        return yield* new SessionEnded({ session: decodeSessionId(row.id) });

      if (row !== undefined) yield* launched(row);

      const done = yield* viaNewerWorker(
        machine,
        "list or switch models",
        (worker) => worker["worker.models"](),
      ).pipe(Effect.result);

      if (Result.isFailure(done)) {
        if (Predicate.isTagged(done.failure, "WorkerOutdated"))
          return yield* done.failure;

        return yield* row === undefined
          ? new NoRunner({ machine: MachineId.make(machine) })
          : noRunner(row);
      }

      return done.success;
    });

    // Switches the model through the worker first: OpenCode reads it before every
    // step, so a turn under way is on it from its next one; the store's profile
    // follows, so About and the peek show it
    const switchModel = Effect.fnUntraced(function* (
      input: SetModel,
      picked: boolean,
      owed: number | null,
    ) {
      const row = yield* requireRow(input.session);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      yield* launched(row);

      if (yield* keptBack(row)) return yield* noRunner(row);

      const done = yield* viaNewerWorker(
        row.machine,
        "list or switch models",
        (worker) =>
          worker["worker.setSessionModel"]({
            session: input.session,
            model: input.model,
          }),
      ).pipe(Effect.result);

      if (Result.isFailure(done)) {
        if (Predicate.isTagged(done.failure, "WorkerOutdated"))
          return yield* done.failure;

        if (Predicate.isTagged(done.failure, "NotRunningHere")) {
          yield* markEnded(row);

          return yield* new SessionEnded({ session: input.session });
        }

        return yield* noRunner(row);
      }

      yield* recordModel(row.id, profileOf(input.model), picked, owed);

      return row;
    });

    const switched = Effect.fnUntraced(function* (row: Row, profile: Profile) {
      yield* publish(row.id);
      yield* note(`Switched ${row.title} to ${profile}`, row, "info", false);
    });

    const setModel = Effect.fn("Sessions.setModel")(function* (
      input: SetModel,
    ) {
      return yield* oneAtATime(
        input.session,
        Effect.gen(function* () {
          // Picked by hand, so it stays: with no move recorded there's nothing to go back from
          const row = yield* switchModel(input, true, null);

          yield* saveMoved(row.id, undefined);
          yield* switched(row, profileOf(input.model));

          return toSession(yield* requireRow(input.session));
        }),
      );
    });

    /**
     * The session's model and its place in the list, or none off it, and
     * whether it was picked by hand. `owed` is the row's `follow` as whoever
     * chose the model read it: a list saved since is still owed, so the model
     * has no place in it yet. A pick by hand settles every save.
     */
    const recordModel = Effect.fnUntraced(
      function* (
        id: string,
        profile: Profile,
        picked: boolean,
        owed: number | null,
      ) {
        const row = yield* rowOf(id);

        if (row === undefined) return;

        const newer = !picked && row.follow !== null && row.follow !== owed;
        const { models } = toSession(row);

        const position =
          newer || models === undefined
            ? undefined
            : positionOf(models, profile);

        yield* sql`UPDATE sessions SET profile = ${profile}, position = ${position ?? null}, switching = NULL,
          picked = ${picked ? 1 : null}, follow = ${newer ? row.follow : null}, model_at = ${yield* nowIso} WHERE id = ${id}`;
      },
      // No save can land between the read and the write
      sql.withTransaction,
      Effect.orDie,
    );

    const saveMoved = Effect.fnUntraced(function* (
      id: string,
      moved: Moved | undefined,
    ) {
      yield* sql`UPDATE sessions SET moved = ${moved === undefined ? null : encodeMoved(moved)} WHERE id = ${id}`.pipe(
        Effect.orDie,
      );
    });

    // ---- going back up a list -------------------------------------------

    /** When a session below the top of its list next tries to go back: the first cooled model above it lifting, else an hour on. */
    const returnAt = Effect.fnUntraced(function* (
      above: ReadonlyArray<Profile>,
    ) {
      const now = yield* DateTime.now;
      const models = new Set(above.map(modelOf));

      const cooling = yield* sql<{
        readonly model: string;
        readonly until: string;
      }>`SELECT model, until FROM model_cooldowns WHERE until > ${DateTime.formatIso(now)} ORDER BY until`.pipe(
        Effect.orDie,
      );

      const lifts = cooling.find((each) => models.has(each.model));

      return lifts === undefined
        ? DateTime.addDuration(now, defaultCooldown)
        : DateTime.makeUnsafe(lifts.until);
    });

    /**
     * Takes a session Upkeep put down its list back to the highest entry usable
     * now, once its time has come: not cooled down, and with room for what it
     * holds. Only between turns, and it says nothing to the session.
     */
    const goBackUnlocked = Effect.fnUntraced(function* (
      id: string,
      turnEnded: boolean,
    ) {
      const row = yield* rowOf(id);

      // A saved list comes first. Not as a turn ends, so a failed one is still
      // answered on the model it failed on
      if (row !== undefined && row.follow !== null) {
        if (!turnEnded) yield* applyList(id);

        return;
      }

      if (row === undefined || row.state !== "idle" || row.moved === null)
        return;

      const { models, moved, position, profile } = toSession(row);

      if (
        models === undefined ||
        moved === undefined ||
        moved.to !== profile ||
        position === undefined ||
        position === 0
      )
        return;

      const now = yield* DateTime.now;
      const unsigned = yield* signedOut.skipped(row.machine);

      // A sign-out is waited out only while the provider is still skipped there
      const signedInAgain =
        moved.signedOut === true && !unsigned.has(providerOf(moved.from));

      if (
        !signedInAgain &&
        DateTime.isLessThan(
          now,
          moved.backAt ?? DateTime.addDuration(moved.at, defaultCooldown),
        )
      )
        return;

      // One limit for all that's asked of the machine
      const beforeLimit = yield* withinLimit;

      const looked = yield* beforeLimit(lookAt(row));

      if (Option.isNone(looked)) return;

      const message = looked.value?.message;
      const cooled = yield* cooledNow();

      /** Records that it's back at, or nearer, the top of its list. */
      const wentUp = Effect.fnUntraced(function* (index: number, to: Profile) {
        yield* recordModel(id, to, false, row.follow);
        // Part of the way up, it's below the top for what holds the top back now,
        // not for the failure that moved it down
        yield* saveMoved(
          id,
          index === 0
            ? undefined
            : {
                from: models[0],
                to,
                ...(cooled.has(modelOf(models[0]))
                  ? { reason: "limit" as const }
                  : unsigned.has(providerOf(models[0]))
                    ? { reason: "provider" as const, signedOut: true }
                    : { reason: "context" as const }),
                at: now,
                backAt: yield* returnAt(models.slice(0, index)),
              },
        );
        yield* publish(id);
        yield* note(`Back on ${to}: ${row.title}`, row, "info", false);
      });

      if (
        message?.role === "assistant" &&
        DateTime.isGreaterThan(message.at, moved.at)
      ) {
        // The turn that just ended failed: `failed` moves it on first
        if (turnEnded && message.error !== undefined && row.stopped === null)
          return;

        // A model Upkeep didn't move it to was picked in OpenCode, so it stays.
        // The one it left counts too, unless the reply is that model failing
        if (
          message.model !== undefined &&
          message.model !== modelOf(profile) &&
          (message.model !== modelOf(moved.from) || message.error === undefined)
        ) {
          // A switch that went through after the limit is no pick
          const index =
            message.model === row.switching
              ? models.findIndex((each) => modelOf(each) === message.model)
              : -1;

          const ours = models[index];

          if (ours !== undefined) return yield* wentUp(index, ours);

          yield* recordModel(id, Profile.make(message.model), true, row.follow);
          yield* saveMoved(id, undefined);
          yield* publish(id);

          return;
        }
      }

      const read = yield* beforeLimit(limitsOf(row.machine));

      if (Option.isNone(read)) return;

      const next = chooseAgain(row, models, cooled, unsigned, read.value);

      if (next === undefined || next.index >= position) {
        yield* saveMoved(id, {
          ...moved,
          backAt: yield* returnAt(models.slice(0, position)),
        });
        yield* publish(id);

        return;
      }

      const switched = yield* beforeLimit(
        viaNewerWorker(row.machine, "list or switch models", (worker) =>
          worker["worker.setSessionModel"]({
            session: decodeSessionId(id),
            model: refOf(next.profile),
          }),
        ).pipe(Effect.result),
      );

      if (Option.isNone(switched)) {
        // It may still go through, and a later turn on it is then no pick
        yield* switchingTo(id, next.profile);

        return;
      }

      if (Result.isSuccess(switched.value))
        yield* wentUp(next.index, next.profile);
    });

    /** Runs what's asked of the machine under one time limit, from now. */
    const withinLimit = Effect.gen(function* () {
      const until =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(goBackLimit);

      return <A, E, R>(asking: Effect.Effect<A, E, R>) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) =>
          asking.pipe(
            Effect.timeoutOption(Duration.millis(Math.max(0, until - at))),
          ),
        );
    });

    /** The highest entry of `models` usable now, with room for what the session holds. */
    const chooseAgain = (
      row: Row,
      models: ReadonlyArray<Profile>,
      cooled: ReadonlySet<string>,
      unsigned: ReadonlySet<string>,
      limits: Limits,
    ) => {
      const own = limits.get(modelOf(toSession(row).profile));
      const capacity = own === undefined ? undefined : capacityOf(own);

      return choose({
        models,
        from: 0,
        cooled,
        signedOut: unsigned,
        limits,
        need:
          row.context_pct === null || capacity === undefined
            ? undefined
            : Math.ceil((row.context_pct / 100) * capacity),
      });
    };

    const switchingTo = (id: string, profile: Profile) =>
      sql`UPDATE sessions SET switching = ${modelOf(profile)} WHERE id = ${id}`.pipe(
        Effect.orDie,
      );

    /** Runs what changes a session's model on its own, one session at a time. */
    const oneAtATime = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const entry = returning.get(id) ?? {
          lock: Semaphore.makeUnsafe(1),
          users: 0,
        };

        returning.set(id, entry);
        entry.users += 1;

        return entry.lock
          .withPermits(1)(effect)
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                entry.users -= 1;

                if (entry.users === 0) returning.delete(id);
              }),
            ),
          );
      });

    const goBack = (id: string, turnEnded = false): Effect.Effect<void> =>
      oneAtATime(id, goBackUnlocked(id, turnEnded)).pipe(
        logged("going back up a list"),
      );

    // ---- following a changed list ----------------------------------------

    /**
     * Moves a session a saved list still owes a move to its first usable model,
     * as a swap by hand does; true when it switched. What can't be done now, on
     * a machine that's away or with everything cooled down, stays owed. Only
     * inside `oneAtATime`.
     */
    const applyList = Effect.fnUntraced(function* (id: string) {
      const row = yield* rowOf(id);

      if (row === undefined || row.follow === null) return false;

      // A subagent that's gone idle has finished
      if (
        row.state === "ended" ||
        row.queued === 1 ||
        (roleSubagent(row) && row.state === "idle")
      ) {
        yield* sql`UPDATE sessions SET follow = NULL WHERE id = ${id} AND follow = ${row.follow}`.pipe(
          Effect.orDie,
        );

        return false;
      }

      const client = yield* channel.worker(MachineId.make(row.machine));

      if (Option.isNone(client) || (yield* keptBack(row))) return false;

      const session = toSession(row);
      const { profile, moved } = session;

      const models =
        session.models ??
        (yield* profileFor(session.role, subagentOwner(session.owner)));

      const beforeLimit = yield* withinLimit;

      // A model picked in OpenCode since Upkeep last set it stays too
      if (row.model_at !== null) {
        const looked = yield* beforeLimit(lookAt(row));

        if (Option.isNone(looked)) return false;

        const message = looked.value?.message;

        if (
          message?.role === "assistant" &&
          message.error === undefined &&
          message.model !== undefined &&
          message.model !== modelOf(profile) &&
          message.model !== row.switching &&
          DateTime.formatIso(message.at) > row.model_at
        ) {
          yield* recordModel(id, Profile.make(message.model), true, row.follow);
          yield* saveMoved(id, undefined);
          yield* publish(id);

          return false;
        }
      }

      const read = yield* beforeLimit(limitsOf(row.machine));

      if (Option.isNone(read)) return false;

      const next = chooseAgain(
        row,
        models,
        yield* cooledNow(),
        yield* signedOut.skipped(row.machine),
        read.value,
      );

      if (next === undefined) return false;

      const backAt =
        next.index === 0
          ? undefined
          : yield* returnAt(models.slice(0, next.index));

      const at = yield* DateTime.now;

      const listed = (from: Profile): Moved => ({
        from,
        to: next.profile,
        // What a client from before `listed` reads
        reason: "provider",
        listed: true,
        at,
        ...(backAt !== undefined && { backAt }),
      });

      if (next.profile === profile) {
        yield* recordModel(id, profile, false, row.follow);
        yield* saveMoved(
          id,
          backAt === undefined
            ? undefined
            : moved?.to === profile
              ? { ...moved, backAt }
              : listed(models[0]),
        );
        yield* publish(id);

        return false;
      }

      const done = yield* beforeLimit(
        switchModel(
          { session: decodeSessionId(id), model: refOf(next.profile) },
          false,
          row.follow,
        ).pipe(Effect.result),
      );

      if (Option.isNone(done)) {
        yield* switchingTo(id, next.profile);

        return false;
      }

      if (Result.isFailure(done.value)) return false;

      yield* saveMoved(id, listed(profile));
      yield* publish(id);

      return true;
    });

    const moveOwed = (id: string) =>
      oneAtATime(id, applyList(id)).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(
            `Sessions: moving ${id} to its new list failed`,
            cause,
          ).pipe(Effect.as(false)),
        ),
      );

    /** Tries again what saved lists still owe, on one machine or on all. */
    const followOwed = Effect.fnUntraced(function* (machine?: MachineId) {
      const owed = yield* sql<{
        readonly id: string;
        readonly machine: string;
      }>`SELECT id, machine FROM sessions WHERE follow IS NOT NULL ORDER BY started_at, id`.pipe(
        Effect.orDie,
      );

      yield* Effect.forEach(
        owed.filter(
          (each) => machine === undefined || each.machine === machine,
        ),
        (each) => moveOwed(each.id),
        { concurrency: 4, discard: true },
      );
    });

    /** The one Log row for a save: what it moved, and how many move later. */
    const moveAll = Effect.fnUntraced(function* (owed: ReadonlyArray<Row>) {
      const done = yield* Effect.forEach(
        owed,
        (row) => Effect.map(moveOwed(row.id), (moved) => ({ row, moved })),
        { concurrency: 4 },
      );

      const moved = done.flatMap((each) =>
        each.moved ? [each.row.title] : [],
      );

      const waiting = yield* sql<{
        readonly id: string;
      }>`SELECT id FROM sessions WHERE follow IS NOT NULL AND id IN ${sql.in(owed.map((row) => row.id))}`.pipe(
        Effect.orDie,
      );

      const sessions = (count: number) =>
        `${count} ${count === 1 ? "session" : "sessions"}`;

      const more = moved.length > 5 ? ` and ${moved.length - 5} more` : "";

      const said = [
        ...(moved.length === 0
          ? []
          : [
              `Moved ${sessions(moved.length)} to a new list's model: ${moved.slice(0, 5).join(", ")}${more}`,
            ]),
        ...(waiting.length === 0
          ? []
          : [`${sessions(waiting.length)} will move when they can`]),
      ];

      if (said.length === 0) return;

      yield* log.append({
        kind: "system",
        text: `Model list changed. ${said.join(". ")}`,
        notable: true,
        level: "info",
      });
    });

    const followLists = Effect.fn("Sessions.followLists")(function* (
      previous: Profiles,
      next: Profiles,
    ) {
      const rows =
        yield* sql<Row>`SELECT * FROM sessions WHERE state != 'ended' ORDER BY started_at, id`.pipe(
          Effect.orDie,
        );

      const owed: Array<Row> = [];

      for (const listed of rows) {
        const subagent = roleSubagent(listed);

        // General, explore and sessions Upkeep didn't start have no list
        if (subagent ? listed.state === "idle" : listed.models === null)
          continue;

        const { role, owner } = toSession(listed);

        const scope = yield* scopeOf(subagent ? subagentOwner(owner) : owner);

        const before = modelsFor(previous, role, scope);
        const after = modelsFor(next, role, scope);

        if (encodeJson(before) === encodeJson(after)) continue;

        yield* Effect.gen(function* () {
          // Read again: a switch or a pick may have been recorded since
          const row = yield* rowOf(listed.id);

          if (row === undefined) return;

          const session = toSession(row);

          // From before picks were kept: off its list is picked by hand,
          // unless that's only because an earlier save hasn't moved it yet
          const picked =
            row.picked === 1 ||
            (row.model_at === null &&
              row.follow === null &&
              positionOf(session.models ?? before, session.profile) ===
                undefined);

          if (row.queued === 1) {
            yield* sql`UPDATE sessions SET models = ${encodeJson(after)}, profile = ${after[0]}, position = 0 WHERE id = ${row.id}`;

            return;
          }

          // Until it's moved it has no place, so a failure starts from the top
          const position =
            picked && !subagent
              ? positionOf(after, session.profile)
              : undefined;

          // A higher count each save, so a switch under way can't settle it
          yield* sql`UPDATE sessions SET models = ${subagent ? null : encodeJson(after)}, position = ${position ?? null},
            picked = ${picked ? 1 : null}, follow = ${picked ? null : (row.follow ?? 0) + 1} WHERE id = ${row.id}`;

          if (!picked) owed.push(row);
        }).pipe(sql.withTransaction, Effect.orDie);

        yield* publish(listed.id);
      }

      if (owed.length > 0)
        yield* moveAll(owed).pipe(
          logged("moving sessions to a new list"),
          Effect.forkIn(scope),
        );
    });

    // ---- failures -------------------------------------------------------

    /** What a failed turn's error says, cut to a line for a message. */
    const gist = (failure: Failed) => failure.message.trim().slice(0, 200);

    /**
     * Switches the session to the entry the list gives next and records the
     * move: the session's `moved`, which its view shows, and a Log row.
     * False when the switch couldn't be made, leaving the session as it was.
     */
    const moveTo = Effect.fnUntraced(function* (
      row: Row,
      next: { readonly profile: Profile },
      why: Exclude<Kind, "other">,
      backAt: DateTime.Utc | undefined,
    ) {
      const from = toSession(row).profile;

      const done = yield* switchModel(
        { session: decodeSessionId(row.id), model: refOf(next.profile) },
        false,
        row.follow,
      ).pipe(Effect.result);

      if (Result.isFailure(done)) return false;

      yield* switched(row, next.profile);

      const now = yield* DateTime.now;

      const moved: Moved = {
        from,
        to: next.profile,
        reason: why === "limit" || why === "context" ? why : "provider",
        at: now,
        // With no time of the provider's, it tries the model again an hour on
        backAt: backAt ?? DateTime.addDuration(now, defaultCooldown),
        ...(why === "blocked" && { blocked: true }),
        ...(why === "auth" && { signedOut: true }),
      };

      yield* saveMoved(row.id, moved);
      yield* publish(row.id);
      yield* note(
        movedText(moved, row.title),
        yield* requireRow(decodeSessionId(row.id)),
      );

      return true;
    });

    /** Tells a session that failed over to carry on, and keeps its idle quiet while it starts. */
    const carryOn = Effect.fnUntraced(function* (row: Row, message: string) {
      recovering.set(
        row.id,
        DateTime.toEpochMillis(yield* DateTime.now) +
          Duration.toMillis(recoveringFor),
      );

      yield* wake({
        session: decodeSessionId(row.id),
        reason: "model",
        message,
      }).pipe(Effect.ignore);
    });

    /**
     * A turn that failed on the session's model, answered by its list and
     * nothing else: a limit cools the model down and moves to the next entry
     * now; a blocked reply moves to the next entry with no retry and no
     * cooldown, as the same conversation is blocked again and the model isn't
     * limited; a model that isn't signed in skips its provider on that
     * computer and moves the same way, as does a model its OpenCode serves
     * none of that provider's; a model missing on its own moves the same way
     * and skips nothing; too much context is compacted first, and if it fails again soon
     * moves to the next entry with a bigger window; a provider error is tried
     * once more on the same model and then moves. Any other error, a session
     * Upkeep didn't start, or a list with nothing usable left changes nothing.
     * True when it moved or retried.
     */
    const recover = Effect.fnUntraced(function* (row: Row, failure: Failed) {
      const said = classify(failure);
      const session = toSession(row);
      const { models } = session;

      const kind =
        said === "route" ? yield* unserved(row.machine, session.profile) : said;

      if (kind === "other") return false;

      // Whatever the session, as the next one there needs to know
      if (kind === "auth")
        yield* signedOut.record(
          row.machine,
          providerOf(session.profile),
          failure.message,
        );

      if (models === undefined) return false;

      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const current = session.profile;
      const model = modelOf(current);
      const limits = yield* limitsOf(row.machine);
      const own = limits.get(model);
      const capacity = own === undefined ? undefined : capacityOf(own);

      let backAt: DateTime.Utc | undefined;

      if (kind === "limit") {
        backAt = cooldownUntil(failure, now);

        yield* coolDown(model, backAt, "limit");
      }

      // Going back to a missing model costs a failed turn, so it waits as long
      if (kind === "auth" || kind === "missing")
        backAt = DateTime.addDuration(now, SignedOut.retryAfter);

      // Runs `choosing` once no switch is under way, with what a saved list
      // still owes settled first, unless the session is off the model that
      // failed by then. Nothing that wakes it goes in: a wake takes this lock
      const stillOnIt = <A, E, R>(
        choosing: (latest: Row) => Effect.Effect<A, E, R>,
      ) =>
        oneAtATime(
          row.id,
          Effect.gen(function* () {
            yield* applyList(row.id);

            const latest = yield* requireRow(decodeSessionId(row.id));
            const { profile } = toSession(latest);

            return modelOf(profile) === model
              ? { on: undefined, chose: yield* choosing(latest) }
              : { on: profile };
          }),
        );

      const toldItMoved = (on: Profile) =>
        carryOn(
          row,
          kind === "blocked"
            ? `Your last reply was blocked by ${current}'s provider. You're now on ${on}. Carry on with the rest of your work. If the blocked step was the task itself, leave that step and report it rather than keep trying.`
            : `Your last turn failed on ${current} (${gist(failure)}). You're now on ${on}. Carry on from where you were.${
                // A worker from before this asks a failed turn for its outcome block
                row.owner_run === null
                  ? ""
                  : " If you were asked for your outcome block since, that was only because the turn failed: do the work first, then end with the block."
              }`,
        );

      // Switched meanwhile, by a saved list, by hand or on its way back up
      const carryOnThere = Effect.fnUntraced(function* (on: Profile) {
        retried.delete(row.id);
        yield* note(
          `${row.title}'s turn failed on ${current}, and it's on ${on} now, so it's carrying on: ${gist(failure)}`,
          row,
          "warn",
        );
        yield* toldItMoved(on);

        return true;
      });

      const waited = yield* stillOnIt(() => Effect.void);

      if (waited.on !== undefined) return yield* carryOnThere(waited.on);

      if (kind === "provider") {
        const before = retried.get(row.id);

        if (
          before === undefined ||
          before.model !== model ||
          nowMs - before.at > Duration.toMillis(retryWindow)
        ) {
          retried.set(row.id, { model, at: nowMs });

          yield* note(
            `${row.title} hit a provider error on ${current}, so it's trying again: ${gist(failure)}`,
            row,
            "warn",
          );
          yield* carryOn(
            row,
            `Your last turn failed on ${current}'s provider (${gist(failure)}). Carry on from where you were.`,
          );

          return true;
        }
      }

      if (
        kind === "context" &&
        (row.compacted_at === null ||
          nowMs - Date.parse(row.compacted_at) >
            Duration.toMillis(compactionWindow))
      ) {
        const compacting = yield* compact({
          session: decodeSessionId(row.id),
        }).pipe(Effect.result);

        if (Result.isSuccess(compacting)) {
          yield* note(
            `${row.title} ran out of room on ${current}, so it's being compacted`,
            row,
            "warn",
          );
          yield* carryOn(
            row,
            `Your context was too large for ${current}, so it has been compacted. Carry on from where you were.`,
          );

          return true;
        }
      }

      const switching = yield* stillOnIt(
        Effect.fnUntraced(function* (latest: Row) {
          const { models: list = models, position } = toSession(latest);

          const need =
            latest.context_pct === null || capacity === undefined
              ? undefined
              : Math.ceil((latest.context_pct / 100) * capacity);

          const next = choose({
            models: list,
            from: (position ?? -1) + 1,
            cooled: yield* cooledNow(),
            signedOut: yield* signedOut.skipped(latest.machine),
            limits,
            need,
            leaving: model,
            larger: kind === "context" ? capacity : undefined,
          });

          return next === undefined
            ? undefined
            : { next, moved: yield* moveTo(latest, next, kind, backAt) };
        }),
      );

      if (switching.on !== undefined) return yield* carryOnThere(switching.on);

      if (switching.chose === undefined) {
        // A blocked reply's Log row is the one saying it stopped
        if (kind !== "blocked")
          yield* note(
            `Couldn't move ${row.title} off ${current}: every model in its list is cooled down, not signed in there or too small`,
            row,
            "warn",
          );

        return false;
      }

      if (!switching.chose.moved) return false;

      retried.delete(row.id);

      yield* toldItMoved(switching.chose.next.profile);

      return true;
    });

    /**
     * A failed turn nothing moved or retried, so someone hears of it: a
     * worker's coordinator is woken with the provider's words, and a
     * coordinator's own is held for the user, once while the item is open.
     * A run's session is left to the run.
     */
    const stop = Effect.fnUntraced(function* (row: Row, failure: Failed) {
      const kind = classify(failure);
      const current = toSession(row).profile;
      const said = gist(failure);

      const why = Match.value(kind).pipe(
        Match.when(
          "blocked",
          () =>
            "the provider blocked its reply, and no other model in its list is left to take it",
        ),
        Match.when("other", () => "its turn failed with an error"),
        Match.orElse(
          () => "its turn failed, and no other model in its list can take it",
        ),
      );

      const stopped: Stopped = {
        message: said,
        at: yield* DateTime.now,
        ...(kind === "blocked" && { blocked: true }),
      };

      yield* sql`UPDATE sessions SET stopped = ${encodeStopped(stopped)} WHERE id = ${row.id}`.pipe(
        Effect.orDie,
      );
      recovering.delete(row.id);
      yield* publish(row.id);
      yield* note(
        `${row.title} stopped on ${current}: ${why}. The provider said: ${said}`,
        row,
        "warn",
      );

      const coordinator = decodeCoordinatorId(row.owner_coordinator);

      if (row.role === "coordinator") {
        if ((yield* heldStopped(row.id)).length > 0) return;

        yield* held.hold({
          key: `${stoppedSubject(row.id)}:${DateTime.formatIso(stopped.at)}`,
          kind: "failure",
          coordinator,
          title: `${row.title} stopped with an error`,
          summary: `${row.title} stopped on ${current} and won't carry on by itself: ${why}. Send it a message, or Start fresh.\n\nThe provider said: ${said}`,
          choices: freshOrLeave,
          about: {
            session: decodeSessionId(row.id),
            subject: stoppedSubject(row.id),
          },
        });
      } else if (row.owner_run === null) {
        partway.delete(row.id);

        yield* wakeCoordinator(
          coordinator,
          "worker",
          `${row.title} (${row.id}) stopped on ${current}: ${why}. The provider said: ${said}\n${kind === "blocked" ? "Don't reword its task to get it past the block: report the blocked step instead. " : ""}sessions.transcript reads its output.`,
        );
      }
    });

    const answerFailure = Effect.fnUntraced(function* (
      row: Row,
      input: Failed,
    ) {
      // A turn someone stopped on purpose isn't a failure
      if (row.state === "ended" || input.type === "aborted") return;

      const logFailure = <A, E>(
        effect: Effect.Effect<A, E>,
        what: string,
        otherwise: A,
      ) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              `${what} ${row.id} from a failed turn failed`,
              cause,
            ).pipe(Effect.as(otherwise)),
          ),
        );

      if (yield* logFailure(recover(row, input), "Recovering", false)) return;

      yield* logFailure(stop(row, input), "Reporting", undefined);
    });

    /** Answers a failure heard before its session was stored, once it is. */
    const answerOnceStored = Effect.fnUntraced(function* (input: Failed) {
      for (let look = 0; look < 30; look++) {
        yield* Effect.sleep("1 second");

        const row = yield* rowOf(input.session);

        if (row !== undefined) return yield* answerFailure(row, input);
      }
    });

    const failed = Effect.fn("Sessions.failed")(function* (input: Failed) {
      // A model OpenCode doesn't serve fails a new session's turn before the
      // start has stored it, and the worker says so only once
      const row = yield* requireRow(input.session).pipe(
        Effect.tapErrorTag("SessionNotFound", () =>
          classify(input) === "other"
            ? Effect.void
            : answerOnceStored(input).pipe(Effect.forkIn(scope)),
        ),
      );

      yield* answerFailure(row, input);
    });

    // Opens the session in a connected desktop's Herdr window: `on`, else the
    // Herdr home, else the session's own machine, else the first by name
    const focus = Effect.fn("Sessions.focus")(function* (input: Focus) {
      const row = yield* requireRow(input.session);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      if (row.queued === 1)
        return yield* new FocusFailed({
          message: `${row.title} is ${row.state === "starting" ? "still starting" : "waiting for a machine with room"}, so there's nothing to open yet.`,
        });

      const all = yield* machines.list();

      const viewers = all
        .filter(
          (each) =>
            each.connected &&
            each.capabilities.tools.includes("herdr-app") &&
            each.capabilities.tools.includes("hc"),
        )
        .toSorted((left, right) => left.id.localeCompare(right.id));

      const viewer =
        input.on === undefined
          ? (viewers.find((each) => each.placement.herdrHome) ??
            viewers.find((each) => each.id === row.machine) ??
            viewers[0])
          : viewers.find((each) => each.id === input.on);

      if (viewer === undefined)
        return yield* new NoRunner({
          runner: "herdr",
          ...(input.on !== undefined && { machine: input.on }),
        });

      if (
        viewer.id !== row.machine &&
        !all.some((each) => each.connected && each.id === row.machine)
      )
        return yield* noRunner(row);

      const done = yield* viaWorker(viewer.id, (worker) =>
        worker["worker.focusSession"]({
          session: input.session,
          machine: MachineId.make(row.machine),
          runner: decodeRunner(row.runner),
          directory: row.directory,
          title: row.title,
        }),
      ).pipe(Effect.result);

      if (Result.isFailure(done)) {
        const failure = done.failure;

        // Only the session's own machine can say it's gone: another viewer's
        // worker is saying what it couldn't find, not that the session ended
        if (Predicate.isTagged(failure, "NotRunningHere")) {
          if (viewer.id !== row.machine)
            return yield* new FocusFailed({
              message: `${viewer.id} couldn't find ${row.title} to bring to the front`,
            });

          yield* markEnded(row);

          return yield* new SessionEnded({ session: input.session });
        }

        if (Predicate.isTagged(failure, "RunnerFailed"))
          return yield* new FocusFailed({ message: failure.message });

        return yield* new NoRunner({ runner: "herdr", machine: viewer.id });
      }

      return { machine: viewer.id, opened: done.success.opened };
    });

    // ---- observing ------------------------------------------------------

    // ---- checkpoints ----------------------------------------------------

    /** Whether anything busy sits below the session: its subagents, and with `throughWorkers` the workers started under it too. */
    const busyBelow = Effect.fnUntraced(function* (
      root: string,
      throughWorkers: boolean,
    ) {
      const rows = throughWorkers
        ? yield* sql<{
            readonly id: string;
          }>`WITH RECURSIVE below(id) AS (
              SELECT id FROM sessions WHERE parent = ${root}
              UNION SELECT s.id FROM sessions s JOIN below ON s.parent = below.id
            )
            SELECT s.id FROM sessions s JOIN below ON below.id = s.id
            WHERE s.state NOT IN ('idle', 'ended') LIMIT 1`.pipe(Effect.orDie)
        : yield* sql<{
            readonly id: string;
          }>`WITH RECURSIVE below(id) AS (
              SELECT id FROM sessions WHERE parent = ${root}
                AND id NOT IN (SELECT session FROM session_starts WHERE session IS NOT NULL)
              UNION SELECT s.id FROM sessions s JOIN below ON s.parent = below.id
                WHERE s.id NOT IN (SELECT session FROM session_starts WHERE session IS NOT NULL)
            )
            SELECT s.id FROM sessions s JOIN below ON below.id = s.id
            WHERE s.state NOT IN ('idle', 'ended') LIMIT 1`.pipe(Effect.orDie);

      return rows.length > 0;
    });

    const millis = (instant: DateTime.DateTime) =>
      DateTime.toEpochMillis(instant);

    /** Asks the coordinator to save its state and start fresh; a refusal is a warning in the Log. */
    const startCheckpoint = (
      coordinator: CoordinatorId,
      reason: "work-done" | "age",
    ) =>
      coordinators.checkpoint({ coordinator, reason }).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          warn(
            `Couldn't start a checkpoint for ${coordinator}: ${error._tag}`,
            coordinator,
          ),
        ),
      );

    /**
     * Starts a checkpoint when the coordinator has finished a unit of work:
     * its session is idle, a work item became done since the last
     * checkpoint, and nothing on that work is running or waits on the user
     * (an open held item about the work or one of its sessions). Other work
     * in progress doesn't hold it back.
     */
    const checkpointCheck = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
    ) {
      const record = yield* coordinators
        .get({ coordinator })
        .pipe(Effect.catchTag("CoordinatorNotFound", () => Effect.void));

      if (record === undefined || record.state !== "active") return;

      const current =
        record.session === undefined ? undefined : yield* rowOf(record.session);

      if (current === undefined || current.state !== "idle") return;

      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const lastAt = record.checkpoint?.lastAt;
      const pendingAt = record.checkpoint?.pending?.at;

      const since = millis(
        lastAt ??
          record.checkpoint?.since ??
          DateTime.makeUnsafe(current.started_at),
      );

      const done = (yield* works.list({
        coordinator,
        states: ["done"],
      })).filter((item) => millis(item.updatedAt) > since);

      if (done.length === 0) return;

      const waiting = yield* held.list({ states: ["open"], area: "all" });

      const finished = yield* Effect.forEach(done, (item) =>
        Effect.gen(function* () {
          const own = yield* sql<{
            readonly id: string;
            readonly state: string;
          }>`SELECT id, state FROM sessions WHERE owner_work = ${item.id}`.pipe(
            Effect.orDie,
          );

          const ids = new Set(own.map((each) => each.id));

          return {
            doneAt: millis(item.updatedAt),
            live: own.filter(
              (each) => each.state !== "ended" && each.id !== current.id,
            ).length,
            held: waiting.filter(
              (entry) =>
                entry.about.work === item.id ||
                (entry.about.session !== undefined &&
                  ids.has(entry.about.session)),
            ).length,
          } satisfies Finished;
        }),
      );

      const due = checkpointDue({
        now,
        idle: true,
        runningBelow: yield* busyBelow(current.id, false),
        pendingAt: pendingAt === undefined ? undefined : millis(pendingAt),
        lastAt: lastAt === undefined ? undefined : millis(lastAt),
        since,
        finished,
      });

      if (due) yield* startCheckpoint(coordinator, "work-done");
    });

    const coordinatorIdle = Effect.fnUntraced(function* (row: Row) {
      const coordinator = decodeCoordinatorId(row.owner_coordinator);
      const now = yield* DateTime.now;
      const nowMillis = DateTime.toEpochMillis(now);

      yield* checkpointCheck(coordinator);

      const days = (yield* infra.settings()).freshSessionDays;

      if (days <= 0) return;

      const age =
        nowMillis - DateTime.toEpochMillis(DateTime.makeUnsafe(row.started_at));

      if (age < Duration.toMillis(Duration.days(days))) return;

      const asking = (yield* held.list({ states: ["open"], area: "all" })).some(
        (item) => item.about.session === row.id,
      );

      if (asking) return;

      const since = DateTime.formatIso(
        DateTime.subtractDuration(now, midConversation),
      );

      const talking = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE session = ${row.id} AND at > ${since}
        AND key NOT LIKE 'held:%' AND key NOT LIKE 'fresh-check:%' AND key NOT LIKE 'stuck:%' AND key NOT LIKE 'since:%' LIMIT 1`.pipe(
        Effect.orDie,
      );

      if (talking.length > 0) return;

      const day = DateTime.formatIso(now).slice(0, 10);

      if (!(yield* claimKey(`fresh-check:${row.id}:${day}`, row.id))) return;

      yield* startCheckpoint(coordinator, "age");
    });

    /** A turn that ended well on a provider this computer said wasn't signed in: it is now. */
    const providerAnswered = Effect.fnUntraced(function* (row: Row) {
      const failedAt = yield* signedOut.failedAt(row.machine);

      if (failedAt.size === 0) return;

      const read = yield* viaWorker(row.machine, (worker) =>
        worker["worker.transcript"]({
          session: decodeSessionId(row.id),
          limit: 3,
        }),
      ).pipe(Effect.option);

      const reply = Option.getOrUndefined(read)?.messages.find(
        (each) => each.role === "assistant",
      );

      if (reply?.model === undefined || reply.error !== undefined) return;

      const provider = providerOf(reply.model);
      const since = failedAt.get(provider);

      if (since !== undefined && DateTime.isGreaterThan(reply.at, since))
        yield* signedOut.works(row.machine, provider);
    });

    /** The session's newest message and its activity time; nothing when its machine can't be asked. */
    const lookAt = Effect.fnUntraced(function* (row: Row) {
      const read = yield* viaWorker(row.machine, (worker) =>
        worker["worker.transcript"]({
          session: decodeSessionId(row.id),
          limit: 1,
        }),
      ).pipe(Effect.option);

      if (Option.isNone(read)) return undefined;

      const message = read.value.messages[0];

      return {
        message,
        activity: message === undefined ? undefined : activityOf(message),
      };
    });

    /** Whether background work the session started is still out. A read that fails counts as out, so nothing is ended on it. */
    const backgroundOut = Effect.fnUntraced(function* (row: Row) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const ended = new Set<string>();
      let before: string | undefined;

      do {
        const read = yield* viaWorker(row.machine, (worker) =>
          worker["worker.transcript"]({
            session: decodeSessionId(row.id),
            limit: 25,
            ...(before !== undefined && { before }),
          }),
        ).pipe(Effect.option);

        if (Option.isNone(read)) return true;

        const out = backgroundIn(read.value.messages, ended, now);

        if (out !== undefined) return out;

        before = read.value.next;
      } while (before !== undefined);

      return false;
    });

    /** Whether an idle worker is only paused: its next turn is about to start, or background work it started is still out. */
    const pausedOn = Effect.fnUntraced(function* (
      row: Row,
      message: TranscriptMessage,
    ) {
      if (turnDue(message, DateTime.toEpochMillis(yield* DateTime.now)))
        return true;

      return (
        (message.role === "assistant" || isBackgroundResult(message)) &&
        (yield* backgroundOut(row))
      );
    });

    /** What the worker itself said last: its newest message, or the reply before a background result. */
    const lastReply = Effect.fnUntraced(function* (
      row: Row,
      newest: TranscriptMessage,
    ) {
      if (!isBackgroundResult(newest)) return newest;

      const read = yield* viaWorker(row.machine, (worker) =>
        worker["worker.transcript"]({
          session: decodeSessionId(row.id),
          limit: 25,
        }),
      ).pipe(Effect.option);

      return Option.isNone(read)
        ? undefined
        : read.value.messages.find((message) => message.role === "assistant");
    });

    /** A paused idle, kept so the sweep looks at it again, even across a restart. */
    const pausedKey = (row: Row) =>
      `paused:${row.id}:${row.state_at ?? row.started_at}`;

    /** A report its coordinator was told of with background work still out, so it isn't told again. */
    const reportedKey = (id: string, message: string) =>
      `told:${id}:${message}`;

    /** Clears a failed turn once a later one has finished: the newest message is a reply from since, with no error of its own. */
    const unstopIfFinished = Effect.fnUntraced(function* (row: Row) {
      if (row.stopped === null) return;

      const message = (yield* lookAt(row))?.message;

      if (
        message?.role !== "assistant" ||
        message.error !== undefined ||
        DateTime.isLessThan(message.at, decodeStopped(row.stopped).at)
      )
        return;

      yield* unstop(row);
    });

    /**
     * A worker going idle: what it last said and how the turn ended. A
     * report clears the count of stops; a second idle in a row that stopped
     * partway, with no report between, is held as a `failure` on its
     * coordinator, and Held's own wake tells it, so this adds none. A turn
     * waiting on something it started never counts and wakes no one, unless
     * it reads as a report with background work still out. One `overdue` has
     * waited as long as it can, so its wording no longer does.
     */
    const idleSaid = Effect.fnUntraced(function* (row: Row, overdue: boolean) {
      const looked = yield* lookAt(row);
      const message = looked?.message;

      if (message !== undefined) {
        const reply = yield* lastReply(row, message);

        const told =
          reply !== undefined && (yield* hasKey(reportedKey(row.id, reply.id)))
            ? reply
            : undefined;

        if (yield* pausedOn(row, message)) {
          yield* claimKey(pausedKey(row), row.id);

          // Background work left running, such as a dev server, mustn't hold a report back. A turn about to start has its own to give
          const report =
            message.role === "assistant" &&
            (asksYou(message.text) || readsAsReport(message.text));

          const wake =
            report &&
            (yield* claimKey(reportedKey(row.id, message.id), row.id));

          if (wake) partway.delete(row.id);

          return {
            text: idleText({
              title: row.title,
              session: row.id,
              last: message,
              ending: wake ? "report" : "waiting",
              background: wake,
            }),
            wake,
            final: false,
          };
        }

        if (told !== undefined)
          return {
            text: idleText({
              title: row.title,
              session: row.id,
              last: message,
            }),
            wake: false,
            final: endingOf(told) === "report" && !asksYou(told.text),
          };
      }

      // Told to carry on after a restart: a turn that ends with no report is flagged at once
      const carried = nudged.delete(row.id);

      if (looked === undefined)
        return {
          text: `${row.title} (${row.id}) is idle. sessions.transcript reads its output.`,
          wake: true,
          final: false,
        };

      const read = endingOf(looked.message);
      const ending = overdue && read === "waiting" ? "stopped" : read;

      const text = idleText({
        title: row.title,
        session: row.id,
        last: looked.message,
        ending,
      });

      if (
        endsAfterReport.includes(row.role) &&
        looked.message !== undefined &&
        (ending !== "report" || asksYou(looked.message.text))
      )
        yield* markRead(row.id, row.state_at ?? row.started_at);

      if (ending === "report") {
        partway.delete(row.id);

        return {
          text,
          wake: true,
          final: looked.message !== undefined && !asksYou(looked.message.text),
        };
      }

      if (ending === "waiting" && !carried)
        return { text, wake: false, final: false };

      const count = Math.max((partway.get(row.id) ?? 0) + 1, carried ? 2 : 0);

      partway.set(row.id, count);

      if (count >= 2)
        yield* held.hold({
          key: `partway:${row.id}`,
          kind: "failure",
          coordinator: decodeCoordinatorId(row.owner_coordinator),
          title: `${row.title} keeps stopping without a report`,
          summary: text,
          choices: [
            { id: "nudge", label: "Nudge it" },
            { id: "end", label: "End it" },
            { id: "leave", label: "Leave it" },
          ],
          recommendation: "nudge",
          about: {
            session: decodeSessionId(row.id),
            subject: partwaySubject(row.id),
          },
        });

      return { text, wake: count < 2, final: false };
    });

    const workerSaid = Effect.fnUntraced(function* (
      row: Row,
      before: string,
      overdue: boolean,
    ) {
      if (before === row.state) return undefined;

      // A turn that failed over is being retried: its idle isn't news
      if (
        row.state === "idle" &&
        (recovering.get(row.id) ?? 0) >
          DateTime.toEpochMillis(yield* DateTime.now)
      )
        return {
          text: `${row.title} (${row.id}) is idle while it carries on after a failed turn.`,
          wake: false,
          final: false,
        };

      // The coordinator has already been told what the failed turn said
      if (row.state === "idle" && row.stopped !== null)
        return {
          text: `${row.title} (${row.id}) is idle after a failed turn.`,
          wake: false,
          final: false,
        };

      switch (row.state) {
        case "idle":
          return yield* idleSaid(row, overdue);
        case "waiting":
          return {
            text: `${row.title} (${row.id}) is waiting: ${row.until ?? "on you"}. sessions.transcript reads its output.`,
            // A permission prompt has one wake, from its held item, which has its id
            wake: row.until?.startsWith("permission: ") !== true,
            final: false,
          };
        case "ended":
          partway.delete(row.id);
          nudged.delete(row.id);

          return {
            text: `${row.title} (${row.id}) ended. sessions.transcript reads its output.`,
            wake: true,
            final: false,
          };
        default:
          return undefined;
      }
    });

    /** What open held items are about: a session one names is waited on, and stays for the answer. */
    const waitedOn = Effect.fnUntraced(function* () {
      return new Set<string>(
        (yield* held.list({ states: ["open"], area: "all" })).flatMap((item) =>
          item.about.session === undefined ? [] : [item.about.session],
        ),
      );
    });

    /** The sessions with a wake stored for them, which ending one would drop. */
    const wakePending = Effect.fnUntraced(function* () {
      const rows = yield* sql<{
        readonly session: string;
      }>`SELECT DISTINCT session FROM session_wakes`.pipe(Effect.orDie);

      return new Set<string>(rows.map((row) => row.session));
    });

    /** The sessions no auto-end touches: one an open held item is about, or one with a wake stored for it. */
    const spared = Effect.fnUntraced(function* () {
      const kept = yield* waitedOn();

      for (const id of yield* wakePending()) kept.add(id);

      return kept;
    });

    /**
     * What a reviewer or researcher said in an idle that wasn't an end (a
     * question, or a turn that stopped partway), kept for the idle it was
     * said in so the sweep doesn't read it again, or end the session when its
     * worker can't be reached, even across a restart.
     */
    const readKey = (id: string, idleAt: string) => `read:${id}:${idleAt}`;

    const markRead = (id: string, idleAt: string) =>
      claimKey(readKey(id, idleAt), id);

    const wasRead = (id: string, idleAt: string) => hasKey(readKey(id, idleAt));

    /**
     * Ends a session nothing needs any more, saying why in the Log (not notable:
     * the end itself is), unless the user is talking to it: the sweep comes
     * back. Whether it did.
     */
    const endFinished = Effect.fnUntraced(function* (row: Row, why: string) {
      const live = yield* rowOf(row.id);

      // Another path got there first, from the row it read earlier
      if (live === undefined || live.state === "ended") return false;

      if (yield* talkingWith(live.id)) return false;

      yield* note(
        `Ending ${row.role} ${row.title}: ${why}`,
        row,
        "info",
        false,
      );

      yield* endTree(decodeSessionId(row.id), {
        by: "upkeep",
        reason: why,
      }).pipe(Effect.catchTag("SessionNotFound", () => Effect.void));

      return true;
    });

    /** Ends the worker's session when the work it's on is done, unless something is still running below it, an open item is about it or, once it has started, a wake is stored for it. Whether it did. */
    const endIfWorkDone = Effect.fnUntraced(function* (
      row: Row,
      kept?: ReadonlySet<string>,
    ) {
      if (row.owner_work === null || row.role === "coordinator") return false;

      const found = yield* works
        .get({ work: decodeWorkId(row.owner_work) })
        .pipe(Effect.option);

      if (
        Option.isNone(found) ||
        found.value.state !== "done" ||
        (yield* busyBelow(row.id, false)) ||
        // A start still waiting ends with its work, pending message or not
        (row.queued === 1
          ? yield* waitedOn()
          : (kept ?? (yield* spared()))
        ).has(row.id)
      )
        return false;

      return yield* endFinished(row, "its work is done");
    });

    /** A work item reached done: its idle sessions end now, and any still busy when they next go idle. */
    const endForDoneWork = Effect.fnUntraced(function* (work: WorkId) {
      const idle = yield* sql<Row>`SELECT * FROM sessions
        WHERE owner_work = ${work} AND (state = 'idle' OR queued = 1) AND role != 'coordinator'
        ORDER BY started_at, id`.pipe(Effect.orDie);

      const kept = yield* spared();

      for (const row of idle) yield* endIfWorkDone(row, kept);
    });

    const react = Effect.fnUntraced(function* (before: Row, after: Row) {
      if (after.role === "coordinator") {
        if (after.state === "idle") yield* coordinatorIdle(after);

        return;
      }

      if (after.owner_run !== null) return;

      yield* workerReacted(before, after);

      if (after.state === "idle" && before.state !== "idle")
        yield* endIfWorkDone(after);

      if (after.state === "ended" && before.state !== "ended")
        yield* checkpointCheck(decodeCoordinatorId(after.owner_coordinator));
    });

    const workerReacted = Effect.fnUntraced(function* (
      before: Row,
      after: Row,
      overdue = false,
    ) {
      const said = yield* workerSaid(after, before.state, overdue);

      if (said === undefined) return;

      if (!said.wake) yield* note(said.text, after, "info", false);
      else {
        yield* wakeCoordinator(
          decodeCoordinatorId(after.owner_coordinator),
          "worker",
          said.text,
        );
      }

      // A reviewer or researcher is done once its report is in; the coordinator
      // reads it from the transcript, which stays. One something is still
      // running below, an open item is about or a wake is stored for is left
      // for the sweep
      if (
        said.final &&
        endsAfterReport.includes(after.role) &&
        !(yield* busyBelow(after.id, false)) &&
        !(yield* spared()).has(after.id)
      )
        yield* endFinished(after, "its report is in");
    });

    const observe = Effect.fn("Sessions.observe")(function* (input: Observed) {
      const before = yield* requireRow(input.session);

      // Before an ended session is passed over: a run's may end before its idle is seen
      if (input.state !== "running") yield* providerAnswered(before);

      // An ended session stays ended: a turn in one, as after a fresh start, mustn't bring it back
      if (before.state === "ended" && input.state !== "ended")
        return toSession(before);

      const at = yield* nowIso;
      const title = input.title ?? before.title;

      const endedAt =
        input.state === "ended" ? (before.ended_at ?? at) : before.ended_at;

      const stateAt = input.state === before.state ? before.state_at : at;

      const foundGone =
        input.state === "ended" && before.state !== "ended"
          ? encodeJson(gone)
          : null;

      // A turn of its ended, so it has answered what the user wrote to it
      if (
        input.state === "idle" &&
        ["starting", "running", "waiting"].includes(before.state)
      )
        yield* words.answered(before.id);

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE sessions SET state = ${input.state}, until = ${input.until ?? null},
              title = ${title}, ended_at = ${endedAt}, state_at = ${stateAt},
              activity = ${input.activity ?? null}, context_pct = ${input.contextPct ?? null},
              ended = COALESCE(ended, ${foundGone})
              WHERE id = ${before.id}`;

            if (title !== before.title) {
              yield* sql`DELETE FROM sessions_search WHERE id = ${before.id}`;
              yield* sql`INSERT INTO sessions_search (title, why, id) VALUES (${title}, ${before.why}, ${before.id})`;
            }
          }),
        )
        .pipe(Effect.orDie);

      const after = yield* requireRow(input.session);

      // A turn that ended has read what was queued behind it; what it hasn't stays
      if (input.state === "idle" && before.state !== "idle")
        yield* unread(after);

      yield* publish(after.id);

      if (before.state !== after.state || before.until !== after.until) {
        watching.delete(after.id);
        yield* sql`DELETE FROM session_says WHERE session = ${after.id} AND (key LIKE 'stuck:%' OR key LIKE 'since:%')`.pipe(
          Effect.orDie,
        );

        if (after.state === "running" || after.state === "waiting")
          yield* sinceOf(after);

        if (after.state === "running") recovering.delete(after.id);
      }

      if (input.state === "ended" && before.state !== "ended") {
        yield* reclaim(after);
        yield* moveEndedWakes(after);
        yield* withdrawUnowned(after);
        yield* unstop(after);
      }

      if (title !== before.title) yield* renameUnowned(after);

      // Before anything stored is delivered, so the newest message is still the turn's
      if (input.state === "idle") {
        yield* unstopIfFinished(after);
        yield* goBack(after.id, true);
      }

      if (input.state === "idle" || input.state === "running")
        yield* deliverStored(after.id);

      yield* react(before, yield* requireRow(input.session)).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`Reacting to ${after.id} failed`, cause),
        ),
      );

      return toSession(yield* requireRow(input.session));
    });

    // ---- transcripts ----------------------------------------------------

    const transcript = Effect.fn("Sessions.transcript")(function* (
      input: ReadTranscript,
    ) {
      const row = yield* requireRow(input.session);

      if (row.queued === 1) return { session: input.session, messages: [] };

      const read = yield* readable(row);

      // Cancelled before it started, so there was never anything to read
      if (waitingStart(read.id))
        return { session: input.session, messages: [] };

      const page = yield* viaWorker(read.machine, (worker) =>
        worker["worker.transcript"](
          Object.assign({}, input, { session: decodeSessionId(read.id) }),
        ),
      ).pipe(Effect.mapError(() => noRunner(read)));

      return { ...page, messages: yield* withAdded(read.id, page.messages) };
    });

    const message = Effect.fn("Sessions.message")(function* (
      input: ReadMessage,
    ) {
      const row = yield* requireRow(input.session);
      const read = row.queued === 1 ? row : yield* readable(row);

      // Never started, so it has no message
      if (row.queued === 1 || waitingStart(read.id))
        return yield* new MessageNotFound(input);

      const found = yield* viaNewerWorker(
        read.machine,
        "read one message",
        (worker) =>
          worker["worker.transcriptMessage"]({
            session: decodeSessionId(read.id),
            message: input.message,
          }),
      ).pipe(
        Effect.mapError((error) =>
          Predicate.isTagged(error, "WorkerOutdated") ||
          Predicate.isTagged(error, "MessageNotFound")
            ? error
            : noRunner(read),
        ),
      );

      const [shown] = yield* withAdded(read.id, [found]);

      return shown ?? found;
    });

    const recordMedia = Effect.fn("Sessions.recordMedia")(function* (
      { session, message, media }: RecordMedia,
      uploader?: string,
    ) {
      const { id } = yield* requireRow(session);

      // The file's move to the user's thread and its row stand or fall together
      yield* Effect.forEach(
        media,
        Effect.fnUntraced(function* (each) {
          const known = yield* sql`SELECT 1 FROM session_media
            WHERE session = ${id} AND message = ${message} AND path = ${each.path}`;

          if (known.length > 0) return;

          let status: RecordedMedia["status"] = each.status;
          let file: string | null = null;

          if (each.status === "kept") {
            const upload = yield* requestFiles.read(each.file);

            // Only a file the worker itself sent, so none of another's is taken
            if (Option.isNone(upload) || upload.value.thread !== uploader)
              return;

            const mime = upload.value.file.mime;

            if (pictureTypes.has(mime) || videoTypes.has(mime)) {
              yield* requestFiles.bind({
                thread: uploader,
                to: `session:${id}:${message}`,
                files: [each.file],
                moveTo: userThread,
              });
              file = each.file;
            } else status = "refused";
          }

          yield* sql`INSERT INTO session_media (session, message, path, status, file)
            VALUES (${id}, ${message}, ${each.path}, ${status}, ${file})`;
        }),
        { discard: true },
      ).pipe(sql.withTransaction, Effect.orDie);

      yield* PubSub.publish(added, { session: id, message });
    });

    /** Says nothing until the waiting start launches or is cancelled, then ends. */
    const followWaiting = (id: string): Stream.Stream<TranscriptMessage> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* PubSub.subscribe(pubsub);

          if ((yield* rowOf(id))?.queued !== 1) return Stream.empty;

          return Stream.fromSubscription(events).pipe(
            Stream.filter(
              (session) => session.id === id && session.state === "ended",
            ),
            Stream.take(1),
            Stream.drain,
          );
        }),
      );

    const follow = (
      input: FollowSession,
    ): Stream.Stream<
      TranscriptMessage,
      SessionNotFound | NoRunner | AfterNotFound
    > =>
      Stream.unwrap(
        requireRow(input.session).pipe(
          Effect.flatMap(readable),
          Effect.flatMap((row) =>
            waitingStart(row.id)
              ? Effect.succeed(followWaiting(row.id))
              : channel.worker(MachineId.make(row.machine)).pipe(
                  Effect.map(
                    Option.match({
                      onNone: () => Stream.fail(noRunner(row)),
                      onSome: (worker) =>
                        followAdded(
                          row.id,
                          worker,
                          worker["worker.followSession"](
                            Object.assign({}, input, {
                              session: decodeSessionId(row.id),
                            }),
                          ),
                          input.brief,
                        ).pipe(
                          Stream.mapError((error) =>
                            Predicate.isTagged(error, "AfterNotFound")
                              ? error
                              : noRunner(row),
                          ),
                        ),
                    }),
                  ),
                ),
          ),
        ),
      );

    // Skills reach a session only from what its catalogue returned: a worker
    // too old to list them would drop the field without a word
    const attachable = Effect.fnUntraced(function* (
      row: Row,
      skills: ReadonlyArray<string> | undefined,
    ) {
      if (skills === undefined || skills.length === 0) return;

      const listed = yield* viaNewerWorker(
        row.machine,
        "attach skills",
        (worker) =>
          worker["worker.catalog"]({ session: decodeSessionId(row.id) }),
      ).pipe(Effect.result);

      if (Result.isFailure(listed)) {
        if (Predicate.isTagged(listed.failure, "WorkerOutdated"))
          return yield* listed.failure;

        if (Predicate.isTagged(listed.failure, "NotRunningHere")) {
          yield* markEnded(row);

          return yield* new SessionEnded({ session: decodeSessionId(row.id) });
        }

        if (!Predicate.isTagged(listed.failure, "RunnerFailed"))
          return yield* noRunner(row);
      }

      const refusal = skillsRefusal(
        Result.isSuccess(listed) ? listed.success : undefined,
        skills,
      );

      if (refusal !== undefined)
        return yield* new SkillsRefused({ message: refusal });
    });

    /**
     * Whether a session's copy could be handed over: a worker's, with a copy,
     * on a machine whose worker stops it when cut off.
     */
    const carryable = Effect.fnUntraced(function* (row: Row) {
      if (row.role === "coordinator" || row.queued === 1) return false;

      if (toOwner(row).run !== undefined) return false;

      if (!(yield* copies.usable(row.id, row.machine))) return false;

      const machine = yield* machines
        .get({ machine: MachineId.make(row.machine) })
        .pipe(Effect.option);

      return (
        Option.isSome(machine) &&
        machine.value.capabilities.handover === true &&
        machine.value.restart?.reason !== "stopped"
      );
    });

    /**
     * Whether what's sent to a session is kept for later: it's on its way to
     * another machine, or its own is away and it can be handed over, where
     * it's sent once it lands.
     */
    const keptBack = Effect.fnUntraced(function* (row: Row) {
      if ((yield* copies.leaving).has(row.id)) return true;

      const client = yield* channel.worker(MachineId.make(row.machine));

      return Option.isNone(client) && (yield* carryable(row));
    });

    /** A run's own agent and an OpenCode subagent take no messages. */
    const takesMessages = Effect.fnUntraced(function* (row: Row) {
      const why = (yield* refusals([toSession(row)])).get(row.id);

      if (why !== undefined)
        return yield* new TakesNoMessages({
          session: decodeSessionId(row.id),
          ...why,
        });
    });

    /** Keeps what the user wrote to an agent, for its coordinator to be told. */
    const heard = (row: Row, key: string, text: string, fromUser: boolean) =>
      fromUser && row.role !== "coordinator"
        ? words.record({
            key,
            session: row.id,
            coordinator: row.owner_coordinator,
            title: row.title,
            text: text === "" ? "(an attachment, with no words)" : text,
          })
        : Effect.void;

    /**
     * `send`, with what the user wrote kept for the coordinator first, as the
     * agent's turn can end before the send does, and taken back when it fails.
     */
    const hearing = <A, E, R>(
      row: Row,
      key: string,
      text: string,
      fromUser: boolean,
      send: Effect.Effect<A, E, R>,
    ) =>
      words.onItsWay(
        key,
        heard(row, key, text, fromUser).pipe(
          Effect.andThen(send),
          Effect.tapError(() => words.forget(key)),
        ),
      );

    const say = Effect.fn("Sessions.say")(function* (
      input: Say,
      fromUser = false,
    ) {
      const row = yield* requireRow(input.session);

      yield* takesMessages(row);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      yield* launched(row);

      const said = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE key = ${input.key}`.pipe(
        Effect.orDie,
      );

      if (said.length > 0) return;

      if (yield* keptBack(row)) {
        yield* state.withPermits(1)(
          keepWake(
            input.key,
            row.id,
            { reason: "said", message: input.text, files: input.files },
            input.skills === undefined ? undefined : { skills: input.skills },
          ),
        );
        yield* claimKey(input.key, row.id);
        yield* heard(row, input.key, input.text, fromUser);
        // It may have come back while this was being kept
        yield* deliverStored(row.id, input.key);

        return;
      }

      yield* attachable(row, input.skills);

      const files = yield* attached(input.files);

      yield* goBack(input.session);

      const send = telling(row, input.key, input.text, (message: string) =>
        viaWorker(row.machine, (worker) =>
          worker["worker.message"]({
            key: input.key,
            session: input.session,
            message,
            ...files,
            ...(input.skills !== undefined && { skills: input.skills }),
            ...(input.steer !== undefined && { steer: input.steer }),
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: limitFor(input.files),
            orElse: () =>
              Effect.fail(new MachineGone({ machine: row.machine })),
          }),
        ),
      ).pipe(
        Effect.catchTag("NotRunningHere", () =>
          markEnded(row).pipe(
            Effect.andThen(
              Effect.fail(new SessionEnded({ session: input.session })),
            ),
          ),
        ),
        Effect.catchTags({
          RunnerFailed: () => Effect.fail(noRunner(row)),
          RpcClientError: () => Effect.fail(noRunner(row)),
          MachineGone: () => Effect.fail(noRunner(row)),
        }),
      );

      yield* hearing(row, input.key, input.text, fromUser, send);

      yield* claimKey(input.key, row.id);
      yield* pruneKeys;
    });

    // ---- commands -------------------------------------------------------

    // The session's folder says what there is, or for a coordinator with
    // nothing running, the scratch folder where its next session would start
    const catalog: (
      input: CatalogSource,
    ) => Effect.Effect<
      Catalog,
      | SessionNotFound
      | SessionEnded
      | CoordinatorNotFound
      | NoRunner
      | WorkerOutdated
    > = Effect.fn("Sessions.catalog")(function* (input: CatalogSource) {
      let row: Row | undefined;

      if ("session" in input) {
        row = yield* requireRow(input.session);

        if (row.state === "ended")
          return yield* new SessionEnded({ session: input.session });

        yield* launched(row);
      } else {
        const { session } = yield* coordinators.get({
          coordinator: input.coordinator,
        });

        const current =
          session === undefined ? undefined : yield* rowOf(session);

        if (current?.state !== "ended") row = current;
      }

      let machine = row?.machine;

      if (machine === undefined) {
        // No session yet, so it's asked where the coordinator would start
        const { coordinatorMachine } = yield* infra.settings();

        machine = yield* machines
          .place(
            {
              kind: "session",
              ...(coordinatorMachine !== undefined && {
                machine: coordinatorMachine,
              }),
            },
            undefined,
            // Listing commands starts nothing, so a busy machine can answer
            { anyLoad: true },
          )
          .pipe(
            Effect.catchTag("NoMachine", () =>
              Effect.fail(noRunnerFor(undefined, coordinatorMachine)),
            ),
          );
      }

      const done = yield* viaNewerWorker(machine, "list commands", (worker) =>
        worker["worker.catalog"](
          row === undefined ? {} : { session: decodeSessionId(row.id) },
        ),
      ).pipe(Effect.result);

      if (Result.isSuccess(done))
        return forChat(
          chatOf(row === undefined ? "coordinator" : toSession(row).role),
          done.success,
          row !== undefined,
        );

      if (Predicate.isTagged(done.failure, "WorkerOutdated"))
        return yield* done.failure;

      if (row === undefined)
        return yield* new NoRunner({ machine: MachineId.make(machine) });

      if (!Predicate.isTagged(done.failure, "NotRunningHere"))
        return yield* noRunner(row);

      yield* markEnded(row);

      if ("session" in input)
        return yield* new SessionEnded({ session: input.session });

      return yield* catalog(input);
    });

    const command = Effect.fn("Sessions.command")(function* (
      input: RunCommand,
      fromUser = false,
    ) {
      const row = yield* requireRow(input.session);

      yield* takesMessages(row);

      if (row.state === "ended")
        return yield* new SessionEnded({ session: input.session });

      yield* launched(row);

      const key = `command:${input.key}`;
      const typed = `/${input.name}${input.text === "" ? "" : ` ${input.text}`}`;

      const run = yield* sql<{
        readonly message: string | null;
      }>`SELECT message FROM session_says WHERE key = ${key}`.pipe(
        Effect.orDie,
      );

      if (run[0] !== undefined)
        return run[0].message === null ? {} : { message: run[0].message };

      // Upkeep's own, not OpenCode's: its apps run compaction themselves
      if (input.name === "compact") {
        if ((input.skills ?? []).length > 0)
          return yield* new SkillsRefused({
            message: "/compact takes no skills.",
          });

        if ((input.files ?? []).length > 0)
          return yield* new CommandFailed({
            message: "/compact takes no files.",
          });

        yield* compact({ session: input.session });
        yield* claimKey(key, row.id);

        return {};
      }

      if (yield* keptBack(row)) {
        yield* state.withPermits(1)(
          keepWake(
            key,
            row.id,
            { reason: "said", message: "", files: input.files },
            { command: input },
          ),
        );
        yield* claimKey(key, row.id);
        yield* heard(row, key, typed, fromUser);
        yield* deliverStored(row.id, key);

        return {};
      }

      yield* attachable(row, input.skills);

      const { files: ids, ...command } = input;
      const files = yield* attached(ids);

      yield* goBack(input.session);

      const send = viaNewerWorker(row.machine, "run commands", (worker) =>
        worker["worker.command"]({ ...command, ...files }),
      ).pipe(
        Effect.timeoutOption(limitFor(ids)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new CommandFailed({
                  message: `/${input.name} got no answer in time, so it may or may not have run. Check before running it again.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

      const done = yield* hearing(row, key, typed, fromUser, send).pipe(
        Effect.result,
      );

      if (Result.isFailure(done)) {
        if (
          Predicate.isTagged(done.failure, "WorkerOutdated") ||
          Predicate.isTagged(done.failure, "CommandFailed")
        )
          return yield* done.failure;

        if (Predicate.isTagged(done.failure, "NotRunningHere")) {
          yield* markEnded(row);

          return yield* new SessionEnded({ session: input.session });
        }

        if (Predicate.isTagged(done.failure, "RunnerFailed"))
          return yield* new CommandFailed({ message: done.failure.message });

        return yield* noRunner(row);
      }

      if (done.success.message !== undefined)
        yield* recordCommand(done.success.message, input);

      yield* claimKey(key, row.id, done.success.message);
      yield* pruneKeys;

      return done.success;
    });

    // ---- his answers ----------------------------------------------------

    const answerText = (item: HeldItem) => {
      const answer = item.answer;

      if (answer === undefined) return "";

      const label = item.choices.find(
        (choice) => choice.id === answer.choice,
      )?.label;

      return [label ?? answer.choice, answer.text]
        .filter((part) => part !== undefined && part !== "")
        .join(": ");
    };

    const moveOwner = Effect.fnUntraced(function* (
      id: SessionId,
      coordinator: CoordinatorId,
    ) {
      const row = yield* rowOf(id);

      if (row === undefined) return;

      const { flagged: _flagged, ...owner } = toOwner(row);
      const moved: Owner = { ...owner, coordinator };

      yield* sql`UPDATE sessions SET owner = ${encodeJson(moved)}, owner_coordinator = ${coordinator} WHERE id = ${id}`.pipe(
        Effect.orDie,
      );

      yield* publish(id);

      const after = yield* rowOf(id);

      if (after !== undefined)
        yield* note(`Moved ${row.title} to ${coordinator}`, after);
    });

    /**
     * A reply goes to the session; one it can't reach goes to its
     * coordinator's current session instead. One that reaches neither is
     * dropped with a warning, unless it's the answer to `keep`, which then
     * waits.
     */
    const deliverReply = Effect.fnUntraced(function* (
      id: SessionId,
      message: string,
      keep?: HeldItem,
    ) {
      const row = yield* rowOf(id);

      yield* wake({ session: id, reason: "reply", message }).pipe(
        Effect.catchTags({
          SessionNotFound: () => Effect.void,
          SessionEnded: () => reroute(row, message, keep),
          NoRunner: () => reroute(row, message, keep),
        }),
      );
    });

    const reroute = Effect.fnUntraced(function* (
      row: Row | undefined,
      message: string,
      keep: HeldItem | undefined,
    ) {
      if (row === undefined) return;

      const coordinator = decodeCoordinatorId(row.owner_coordinator);
      const target = yield* currentSessionOf(coordinator);

      const undelivered = (warning: string) =>
        keep === undefined ? warn(warning, coordinator) : keepAnswer(keep);

      if (target === undefined || target === row.id)
        return yield* undelivered(
          `A reply from the user to ${row.title} had nowhere to go`,
        );

      yield* wake({
        session: target,
        reason: "reply",
        message: `From ${row.title}, which ended: ${message}`,
      }).pipe(
        Effect.catch((error) =>
          undelivered(
            `A reply from the user to ${row.title} wasn't delivered: ${error._tag}`,
          ),
        ),
      );
    });

    /** Marks an answer as waiting for a session, then tries its coordinator. */
    const keepAnswer = Effect.fnUntraced(function* (item: HeldItem) {
      yield* sql`UPDATE session_says SET message = ${waiting} WHERE key = ${`held:${item.id}`}`.pipe(
        Effect.orDie,
      );
      yield* tellOrWait(item);
    });

    const tellOrWait = Effect.fnUntraced(function* (item: HeldItem) {
      if (!(yield* tellCoordinator(item)))
        yield* warn(
          `Kept the answer to "${item.title}": no session of ${item.coordinator} or General is running`,
          item.coordinator,
        );
    });

    /**
     * Hands a waiting answer to the live session of the coordinator it was
     * held for, or of its successor once that's retired, or to General's when
     * that has none; false when neither has one, so it keeps waiting. Its wake is stored as the wait ends, in one
     * step, so it's sent once. A session that recorded the answer itself
     * already has it.
     */
    const tellCoordinator = Effect.fnUntraced(function* (
      item: HeldItem,
    ): Effect.fn.Return<boolean> {
      const key = `held:${item.id}`;

      const pending = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE key = ${key} AND message = ${waiting}`.pipe(
        Effect.orDie,
      );

      if (pending.length === 0) return true;

      // A rule for every repository is Machines' to make, whoever held the card
      const everywhere = item.answer?.picked === "allow-everywhere";
      const owner = everywhere ? machinesCoordinator : item.coordinator;
      const heir = (yield* heirOf(owner))?.id ?? owner;

      // Asleep, it's started first and then told as any live one
      if (yield* isAsleep(heir))
        yield* tryWakeCoordinator(
          heir,
          "reply",
          "An answer came in while you slept; it follows as a message.",
        );

      const own = yield* liveSessionOf(heir);
      const row = own ?? (yield* liveSessionOf(general));

      if (row === undefined) return false;

      const to = own === undefined ? general : heir;
      const meant = to === owner ? "" : ` for ${owner}`;
      const session = item.about.session;

      const asker = session === undefined ? undefined : yield* rowOf(session);

      const from =
        asker === undefined ? "" : `From ${asker.title}, which ended: `;

      const scope =
        item.answer?.choice === "allow-for" && item.answer.scope !== undefined
          ? ` for ${item.answer.scope}`
          : "";

      const about = [item.id, item.about.work].filter((id) => id !== undefined);
      const agent = item.answer?.decidedBy;

      const message =
        item.kind === "permission"
          ? everywhere
            ? `The user answered "${item.choices.find((choice) => choice.id === "allow-everywhere")?.label}" on "${item.title}"${meant}${session === undefined ? "" : ` from session ${session}`}. Upkeep allows it itself from now on; put exactly those kinds in the global rules too, and report done.`
            : `${agent === undefined ? "The user" : `The agent ${agent.name}, not the user,`} allowed "${item.title}"${meant}${session === undefined ? "" : ` from session ${session}`}: ${item.answer?.choice}${scope}. Make the wider config change and report done.`
          : `${from}${agent === undefined ? "Answered" : `The agent ${agent.name}, not the user, answered`} "${item.title}"${meant} (${about.join(", ")}): ${answerText(item)}`;

      // The session that answered knows already
      const known =
        item.kind !== "permission" &&
        (agent ?? item.answer?.recordedBy)?.session === row.id;

      const outcome = yield* state.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              if ((yield* rowOf(row.id))?.state === "ended")
                return "ended" as const;

              // Claimed by whoever clears it, so it's told once
              const claimed = yield* sql<{
                readonly key: string;
              }>`UPDATE session_says SET message = NULL WHERE key = ${key} AND message = ${waiting} RETURNING key`;

              if (claimed.length === 0) return "done" as const;

              return !known &&
                (yield* storeWake(key, row.id, { reason: "reply", message }))
                ? ("news" as const)
                : ("stored" as const);
            }),
          )
          .pipe(Effect.orDie),
      );

      // It ended while the answer was being written for it
      if (outcome === "ended") return yield* tellCoordinator(item);

      if (outcome === "news") yield* publish(row.id);

      if (outcome !== "done" && !known) yield* deliverStored(row.id);

      return true;
    });

    /** Tries every answer still waiting for a session. */
    const tellWaiting = Effect.gen(function* () {
      const pending = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE message = ${waiting} AND key LIKE 'held:%' ORDER BY at, rowid`.pipe(
        Effect.orDie,
      );

      for (const { key } of pending) {
        const item = yield* held
          .get({ held: HeldId.make(key.slice("held:".length)) })
          .pipe(
            Effect.catchTag("HeldNotFound", () => Effect.succeed(undefined)),
          );

        if (item !== undefined) yield* tellCoordinator(item);
      }
    });

    const answered = Effect.fnUntraced(function* (item: HeldItem) {
      if (item.state !== "answered" || item.answer === undefined) return;

      const session = item.about.session;

      // A review with a change has its own settling, so no one is owed it
      const detail =
        item.kind === "review"
          ? yield* held
              .detail({ held: item.id })
              .pipe(Effect.orElseSucceed(() => null))
          : null;

      const owed = detail === null && owedToCoordinator(item);

      const claimed = yield* claimKey(
        `held:${item.id}`,
        session ?? "",
        owed ? waiting : undefined,
      );

      if (!claimed) return;

      // Its prompt's reply can't say who gave it, so the asking session is told here
      if (
        item.kind === "permission" &&
        session !== undefined &&
        item.answer.decidedBy !== undefined &&
        item.answer.decidedBy.session !== session
      )
        yield* deliverReply(
          session,
          `The agent ${item.answer.decidedBy.name}, not the user, answered your permission prompt "${item.title}": ${answerText(item)}`,
        );

      if (item.kind === "unowned-session") {
        const chosen = item.answer.choice;

        if (session === undefined || chosen === undefined) return;

        const exists = yield* coordinators
          .get({ coordinator: decodeCoordinatorId(chosen) })
          .pipe(
            Effect.map((found) => found.state === "active"),
            Effect.catchTag("CoordinatorNotFound", () => Effect.succeed(false)),
          );

        if (exists) yield* moveOwner(session, decodeCoordinatorId(chosen));

        return;
      }

      if (owed) return yield* tellOrWait(item);

      if (item.kind === "permission") return;

      // A review with a change is settled by `review-settle`, not by telling
      // its builder. Dropped or started fresh, its builder ends here, as the
      // answer is final. An Approve that fails is held again for another
      // answer, so its builder stays for that, and a resume is left to the run
      // that resumes it: the sweep ends them once nothing waits on them
      if (item.kind === "review") {
        if (detail !== null && detail.handler !== "shepherd") {
          const builder = detail.session ?? session;

          if (
            builder !== undefined &&
            (item.answer.choice === "drop" ||
              item.answer.choice === "revise-fresh")
          )
            yield* endTree(
              builder,
              answerer(
                item.answer,
                item.answer.choice === "drop"
                  ? "its review was dropped"
                  : "its review is to be revised from fresh",
              ),
            ).pipe(Effect.catchTag("SessionNotFound", () => Effect.void));

          return;
        }

        // Shepherd's own loop settles the fix it held
        if (detail !== null && session === undefined) return;
      }

      if (session === undefined) return;

      // A session that keeps stopping partway: Nudge it, End it or Leave it
      if (
        item.kind === "failure" &&
        item.about.subject === partwaySubject(session)
      ) {
        partway.delete(session);

        if (item.answer.choice === "nudge")
          yield* deliverReply(
            session,
            "You stopped without a report. Carry on, and finish with a report of what is done and what is left.",
          );

        if (item.answer.choice === "end")
          yield* endTree(
            session,
            answerer(item.answer, "it kept stopping without a report"),
          ).pipe(Effect.catchTag("SessionNotFound", () => Effect.void));

        return;
      }

      // A coordinator stopped by a failed turn: Start fresh, Leave it, or a message for it
      if (
        item.kind === "failure" &&
        item.about.subject === stoppedSubject(session)
      ) {
        if (item.answer.choice === "leave") return;

        if (item.answer.choice === "fresh") {
          // A worker's own card starts it afresh, not the coordinator it works for
          if ((yield* rowOf(session))?.role === "coordinator")
            yield* coordinators.freshSession({
              coordinator: item.coordinator,
              reason: "by-hand",
            });
          else
            yield* fresh({
              session,
              handover: `The session before you was stopped: ${item.title}. Read what it was doing and carry on. Find out why a script of its got stuck before running it again, and never unchanged.`,
            });

          return;
        }
      }

      const agent = item.answer.decidedBy;

      yield* deliverReply(
        session,
        `${agent === undefined ? "Answered" : `The agent ${agent.name}, not the user, answered`} "${item.title}": ${answerText(item)}`,
        item.kind === "decision" || (item.kind === "review" && detail === null)
          ? item
          : undefined,
      );
    });

    const logged =
      (what: string) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logError(`Sessions: ${what} failed`, cause),
          ),
        );

    /** What wakes a coordinator when it's newly held. */
    const wakingKinds: ReadonlyArray<HeldItem["kind"]> = [
      "failure",
      "permission",
      "unowned-session",
      "asks-you",
    ];

    /** Past this age an open item is old news, so a later write to it (a send to the Inbox) wakes no one. */
    const freshFor = Duration.minutes(10);

    /** Items one coordinator is woken for within this long of each other come in one wake. */
    const gatherFor = Duration.seconds(3);

    const heldText = (items: ReadonlyArray<HeldItem>, to: CoordinatorId) => {
      const lines = (item: HeldItem) => {
        const repeats = repeated.get(item.id) ?? 0;

        return [
          item.coordinator === to
            ? `Held ${item.kind} ${item.id}: ${item.title}`
            : `Held ${item.kind} ${item.id} for ${item.coordinator}, which can't take it: ${item.title}`,
          item.summary,
          repeats === 0
            ? ""
            : `It repeats ${repeats} earlier open ${repeats === 1 ? "item" : "items"} on the same subject, now superseded.`,
        ].filter((line) => line !== "");
      };

      const [only] = items;

      if (items.length === 1 && only !== undefined)
        return lines(only).join("\n");

      return [
        `${items.length} items were held within moments of each other:`,
        ...items.flatMap((item) =>
          lines(item).map((line, index) =>
            index === 0 ? `- ${line}` : `  ${line}`,
          ),
        ),
      ].join("\n");
    };

    const toldKey = (item: HeldItem) => `held:new:${item.id}`;

    const markTold = (item: HeldItem) =>
      claimKey(toldKey(item), item.about.session ?? "");

    const askText = (
      item: HeldItem,
      until: NonNullable<HeldItem["withCoordinator"]>["until"],
      barred: boolean,
    ) => {
      const asked = item.permission;

      return [
        `Held permission ${item.id}: ${item.title}`,
        ...(asked === undefined
          ? [item.summary]
          : [
              `Session ${item.about.session ?? "unknown"}${item.about.work === undefined ? "" : `, ${item.about.work}`}${asked.repository === undefined ? "" : `, ${asked.repository}`} on ${asked.machine}. ${asked.sentence}.`,
              ...(asked.askedBy === undefined
                ? []
                : [formatWakeAskedBy(asked.askedBy)]),
              fenced(asked.code, asked.language),
            ]),
        `Yours to answer until ${DateTime.formatIso(until)}, then it's denied, with upkeep_held_answer and note { verdict, rule?, why }. Allow it once (choice allow-once) only if it's correct and safe. Otherwise deny it (choice deny) and say in text what to do instead: a denial is better than asking the user. You can't give a lasting answer.`,
        barred
          ? "You can't allow this one: it could bring Home Assistant down, restart or power off a machine, or post in the user's name. Deny it, or pass it on with upkeep_held_escalate and a reason only if the user asked for that very thing."
          : "This one isn't passed on: allow it or deny it.",
      ].join("\n");
    };

    /**
     * A permission's one wake, with its id: the coordinator that has it, else
     * General unless it's General's own. One nobody could be woken for waits,
     * and is tried again on its next write.
     */
    const askCoordinator = Effect.fnUntraced(function* (item: HeldItem) {
      if (item.withCoordinator === undefined) return;

      const told = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE key = ${toldKey(item)}`.pipe(
        Effect.orDie,
      );

      if (told.length > 0) return;

      const { coordinator, until } = item.withCoordinator;

      const asker =
        (yield* asking.parentOf(yield* asking.keyOf(item.id))) ??
        item.about.session;

      const generals = (yield* liveSessionOf(general))?.id;
      const text = askText(item, until, yield* asking.barred(item.id));

      for (const to of new Set([coordinator, general])) {
        if (to === general && asker !== undefined && asker === generals)
          continue;

        if (!(yield* reachable(to))) continue;

        if (yield* tryWakeCoordinator(to, "held", text)) {
          yield* markTold(item);

          if (to !== coordinator) yield* asking.handOn(item.id, to);

          return;
        }
      }
    });

    /**
     * Wakes a coordinator once for what was held for it in the last few
     * seconds, leaving out what was answered or superseded since. A
     * coordinator with no live session, or one that can't be woken, hears
     * it as General does. The items are only marked told once a wake was
     * sent or stored, so a failed one tries again on the item's next write.
     */
    const flushHeld = Effect.fnUntraced(function* (target: CoordinatorId) {
      const batch = gathering.get(target) ?? [];

      gathering.delete(target);

      for (const item of batch) gathered.delete(item.id);

      const items: Array<HeldItem> = [];

      for (const item of batch) {
        const current = yield* held
          .get({ held: item.id })
          .pipe(
            Effect.catchTag("HeldNotFound", () => Effect.succeed(undefined)),
          );

        if (current?.state === "open") items.push(current);
      }

      let sent = items.length === 0;

      if (!sent) {
        const to = (yield* reachable(target)) ? target : general;

        sent = yield* tryWakeCoordinator(to, "held", heldText(items, to));

        if (!sent && to !== general)
          sent = yield* tryWakeCoordinator(
            general,
            "held",
            heldText(items, general),
          );
      }

      for (const item of batch) repeated.delete(item.id);

      if (sent) for (const item of batch) yield* markTold(item);
    });

    /**
     * Wakes the owning coordinator for each new failure, permission, unowned
     * session or asks-you item, in one wake for those opened close together;
     * wiki-change and review items wake no one. An item on a coordinator's
     * own session, or on a coordinator that's gone or has no live session,
     * goes to General. Items it supersedes are counted as they're published.
     */
    const opened = Effect.fnUntraced(function* (item: HeldItem) {
      if (
        item.state === "superseded" &&
        item.supersededBy !== undefined &&
        gathered.has(item.supersededBy)
      )
        repeated.set(
          item.supersededBy,
          (repeated.get(item.supersededBy) ?? 0) + 1,
        );

      // A permission is never gathered with others: its coordinator hears at once
      if (item.kind === "permission") {
        if (item.state === "open") yield* askCoordinator(item);

        return;
      }

      if (
        item.state !== "open" ||
        !wakingKinds.includes(item.kind) ||
        gathered.has(item.id)
      )
        return;

      // Its own failed turn is the user's to answer, so no coordinator is woken for it
      if (
        item.about.session !== undefined &&
        item.about.subject === stoppedSubject(item.about.session)
      )
        return;

      const now = DateTime.toEpochMillis(yield* DateTime.now);

      if (
        now - DateTime.toEpochMillis(item.createdAt) >
        Duration.toMillis(freshFor)
      )
        return;

      const told = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM session_says WHERE key = ${toldKey(item)}`.pipe(
        Effect.orDie,
      );

      if (told.length > 0) return;

      const origin =
        item.about.session === undefined
          ? undefined
          : yield* rowOf(item.about.session);

      const active = yield* coordinators
        .get({ coordinator: item.coordinator })
        .pipe(
          Effect.map((found) => found.state === "active"),
          Effect.catchTag("CoordinatorNotFound", () => Effect.succeed(false)),
        );

      const target =
        active && origin?.role !== "coordinator" ? item.coordinator : general;

      // General's own session is the one asking, so there's no one to tell
      if (
        target === general &&
        origin?.role === "coordinator" &&
        origin.owner_coordinator === general
      ) {
        yield* markTold(item);

        return;
      }

      gathered.add(item.id);

      const batch = gathering.get(target);

      if (batch !== undefined) {
        batch.push(item);

        return;
      }

      gathering.set(target, [item]);

      yield* Effect.sleep(gatherFor).pipe(
        Effect.andThen(flushHeld(target)),
        logged("waking for held items"),
        Effect.forkIn(scope),
      );
    });

    /** A held item closing may have been the last thing on a finished piece of work. */
    const closedCheckpoint = Effect.fnUntraced(function* (item: HeldItem) {
      if (item.state === "open") return;

      const owners = new Set<CoordinatorId>([item.coordinator]);

      if (item.about.work !== undefined) {
        const owner = yield* works.ownerOf({ work: item.about.work }).pipe(
          Effect.map((found) => found.coordinator),
          Effect.catchTag("WorkNotFound", () => Effect.void),
        );

        if (owner !== undefined) owners.add(owner);
      }

      for (const coordinator of owners) yield* checkpointCheck(coordinator);
    });

    const catchUpAnswers = Effect.gen(function* () {
      const cutoff =
        DateTime.toEpochMillis(yield* DateTime.now) -
        Duration.toMillis(keptFor);

      const items = yield* held.list({ states: ["answered"], area: "all" });

      for (const item of items) {
        if (
          item.answer !== undefined &&
          DateTime.toEpochMillis(item.answer.at) >= cutoff
        )
          yield* answered(item);
      }

      yield* tellWaiting;
    });

    const deliverTo = Effect.fnUntraced(function* (machine: MachineId) {
      const waiting = yield* sql<{
        readonly id: string;
      }>`SELECT DISTINCT s.id FROM sessions s JOIN session_wakes w ON w.session = s.id
        WHERE s.machine = ${machine}`.pipe(Effect.orDie);

      for (const session of waiting) yield* deliverStored(session.id);
    });

    // ---- stalls ---------------------------------------------------------

    /**
     * Wakes the coordinator once for a stall: a session starting for five
     * minutes, running with no activity for half an hour, or waiting on a
     * permission for ten minutes. The wake is keyed by the stall (when it
     * started, the activity it stopped at, or the permission it waits on) and
     * the key is cleared when the session's state changes, so one stall wakes
     * once and a new one after activity wakes again. A coordinator's own
     * session reports to General.
     */
    const checkOne = Effect.fnUntraced(function* (row: Row, now: number) {
      const known = watching.get(row.id);

      const entry: Watched =
        known !== undefined &&
        known.state === row.state &&
        known.until === row.until
          ? known
          : {
              state: row.state,
              until: row.until,
              since:
                row.state === "starting"
                  ? DateTime.toEpochMillis(DateTime.makeUnsafe(row.started_at))
                  : yield* sinceOf(row),
              activity: undefined,
            };

      watching.set(row.id, entry);

      let last: TranscriptMessage | undefined;

      if (
        row.state === "running" &&
        (entry.activity === undefined ||
          now - entry.activity >= Duration.toMillis(runningStuckAfter))
      ) {
        const looked = yield* lookAt(row);

        if (looked === undefined) return;

        last = looked.message;
        entry.activity = looked.activity ?? entry.since;
      }

      const stall = stallOf({
        state: row.state,
        until: row.until,
        now,
        since: entry.since,
        activity: entry.activity,
      });

      if (stall === undefined) return;

      const identity = Match.value(stall.kind).pipe(
        Match.when("running", () => String(entry.activity)),
        Match.when("starting", () => String(entry.since)),
        Match.when("waiting", () => row.until ?? ""),
        Match.exhaustive,
      );

      if (
        !(yield* claimKey(`stuck:${row.id}:${stall.kind}:${identity}`, row.id))
      )
        return;

      if (stall.kind === "waiting") last = (yield* lookAt(row))?.message;

      const text = stuckText({
        title: row.title,
        session: row.id,
        stall,
        until: row.until,
        last,
      });

      const coordinator =
        row.role === "coordinator"
          ? general
          : decodeCoordinatorId(row.owner_coordinator);

      yield* note(text, row, "warn");

      // Its open request already reached whoever answers it, so no second wake.
      // One with none, such as a subagent's, is told as any stall is.
      if (
        stall.kind === "waiting" &&
        (yield* held.list({ states: ["open"], area: "all" })).some(
          (item) => item.kind === "permission" && item.about.session === row.id,
        )
      )
        return;

      // A permission has its own card, so one that can't be told gets no other
      if (
        stall.kind === "waiting" &&
        (yield* currentSessionOf(coordinator)) === row.id
      )
        return;

      yield* tellAbout(row, coordinator, `${row.title} looks stuck`, text);
    });

    const nudgeFailed = Effect.fn("Sessions.nudgeFailed")(function* (
      input: NudgeFailed,
    ) {
      const row = yield* requireRow(input.session);

      yield* tellAbout(
        row,
        row.role === "coordinator"
          ? general
          : decodeCoordinatorId(row.owner_coordinator),
        `${row.title} didn't carry on after a restart`,
        `${row.title} (${row.id}) was mid-turn when OpenCode restarted, and nudging it to carry on failed (${input.error}). It is idle now; sessions.transcript reads its output.`,
      );
    });

    const scriptStuck = Effect.fn("Sessions.scriptStuck")(function* (
      input: ScriptStuck,
    ) {
      const row = yield* requireRow(input.session);

      if (row.state === "ended") return;

      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const last = scriptsStopped.get(row.id);

      const again =
        last !== undefined && now - last < Duration.toMillis(scriptAgainWithin);

      // The session that made this OpenCode subagent: one Upkeep started has a
      // `session_starts` row, whoever its parent is
      const started =
        yield* sql`SELECT 1 FROM session_starts WHERE session = ${row.id}`.pipe(
          Effect.orDie,
        );

      const parent =
        row.parent === null || started.length > 0
          ? undefined
          : yield* rowOf(row.parent);

      // The first time it's told why in the same step that stops it; a second
      // time it's only stopped, so it can't go straight back to it
      const stopped = yield* viaWorker(row.machine, (worker) =>
        worker["worker.stopScript"]({
          session: input.session,
          script: input.script,
          seen: input.seen,
          again,
          message: scriptStuckText(input.seen, again),
          ...(parent !== undefined &&
            parent.state !== "ended" && {
              parent: {
                session: decodeSessionId(parent.id),
                message: scriptStuckParentText(row, input.seen, again),
              },
            }),
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () => Effect.fail(new MachineGone({ machine: row.machine })),
        }),
        Effect.map((done) => (done ? "stopped" : "ended")),
        Effect.catch((error) =>
          Effect.logWarning(
            `Couldn't stop ${row.id}'s stuck script: ${error._tag}`,
          ).pipe(Effect.as("failed" as const)),
        ),
      );

      // It ended, or is asking the user something: nothing to stop or count
      if (stopped === "ended") return;

      scriptsStopped.set(row.id, now);

      const what =
        stopped === "stopped"
          ? "Stopped a script that was stuck"
          : "Couldn't stop a script that's stuck";

      yield* note(`${what} in ${row.title}: ${input.seen}`, row, "warn");

      // A run's agent step fails as it does now, and the run says so
      if (!again || row.owner_run !== null) return;

      yield* holdStopped(
        row,
        `${row.title}'s script got stuck again`,
        `${what}, for the second time in ${Duration.toMinutes(scriptAgainWithin)} minutes: ${input.seen}. ${row.title} wasn't asked to carry on this time. ${parent === undefined ? "Send it a message, or Start fresh." : `It's a subagent of ${parent.title}, which was told.`}`,
        // A fresh session would be one its parent can't follow
        parent === undefined ? freshOrLeave : leave,
      );
    });

    const checkStuck = Effect.gen(function* () {
      const now = DateTime.toEpochMillis(yield* DateTime.now);

      const rows =
        yield* sql<Row>`SELECT * FROM sessions WHERE state IN ('starting', 'running', 'waiting') AND queued IS NULL`.pipe(
          Effect.orDie,
        );

      const live = new Set(rows.map((row) => row.id));

      for (const id of watching.keys()) if (!live.has(id)) watching.delete(id);

      for (const row of rows)
        yield* checkOne(row, now).pipe(
          logged(`checking ${row.id} for a stall`),
        );
    });

    yield* Effect.sleep(checkStuckEvery).pipe(
      Effect.andThen(checkStuck.pipe(logged("checking for stalls"))),
      Effect.forever,
      Effect.forkScoped,
    );

    // ---- sessions nothing needs any more --------------------------------

    /**
     * Ends the sessions of runs that have left the table when nothing needs
     * them. A run's finish ends its sessions (`endRunSessions`), and the sweep
     * ends the idle ones of every run that is gone, whenever it left: nothing
     * else ends one when its question is answered or superseded, when a
     * retried step makes a second builder for a review that already exists,
     * when the link drops under the step's own end, or when the run was
     * pruned before this ran. A session stays when:
     *
     * - its run is still there (queued, running or deferred);
     * - an open item is about it, a wake is stored for it, or something below
     *   it is busy;
     * - a review about it was answered "resume" and its note hasn't gone to it
     *   yet (the answer is newer than its idle clock and still within the
     *   week its worktree is kept), or a `review-settle` run for an answered
     *   review about it is still queued or running.
     */
    const endGoneRunSessions = Effect.fnUntraced(function* (
      candidates: ReadonlyArray<Row>,
    ) {
      if (candidates.length === 0) return;

      const now = yield* DateTime.now;

      const waiting = yield* spared();

      const gone = yield* Effect.filter(candidates, (row) =>
        row.owner_run === null || waiting.has(row.id)
          ? Effect.succeed(false)
          : runs.get({ run: RunId.make(row.owner_run) }).pipe(
              Effect.as(false),
              Effect.catchTag("RunNotFound", () => Effect.succeed(true)),
            ),
      );

      if (gone.length === 0) return;

      const answers = yield* held.list({
        kinds: ["review"],
        states: ["answered"],
        area: "all",
      });

      const settling = new Set<string>();

      for (const pending of yield* runs.list({
        automation: AutomationId.make("review-settle"),
      })) {
        const named = decodeSettling(pending.bindings.payload);

        if (Option.isSome(named)) settling.add(named.value.held);
      }

      const keptSince = DateTime.toEpochMillis(
        DateTime.subtractDuration(now, keptFor),
      );

      for (const row of gone) {
        const idleSince = DateTime.toEpochMillis(
          DateTime.makeUnsafe(row.state_at ?? row.started_at),
        );

        const wanted = answers.some((item) => {
          if (item.about.session !== row.id || item.answer === undefined)
            return false;

          const answeredAt = DateTime.toEpochMillis(item.answer.at);

          return (
            settling.has(item.id) ||
            (item.answer.choice === "revise-resume" &&
              answeredAt > idleSince &&
              answeredAt >= keptSince)
          );
        });

        if (wanted || (yield* busyBelow(row.id, false))) continue;

        yield* endFinished(
          row,
          `its run ${row.owner_run} is gone and nothing is waiting on it`,
        );
      }
    });

    /** A run finished, with any result and its output recorded: its sessions end, in whatever state they are. */
    const endRunSessions = Effect.fnUntraced(function* (run: RunId) {
      const own =
        yield* sql<Row>`SELECT * FROM sessions WHERE owner_run = ${run}
        AND state != 'ended' AND role != 'coordinator' ORDER BY started_at, id`.pipe(
          Effect.orDie,
        );

      yield* endGoneRunSessions(own);
    });

    /** Takes a worker's idle again, as its event did, if it's still the same one. */
    const hearIdle = Effect.fnUntraced(function* (row: Row, overdue: boolean) {
      const live = yield* rowOf(row.id);

      if (live?.state === "idle" && live.state_at === row.state_at)
        yield* workerReacted({ ...live, state: "running" }, live, overdue);
    });

    /**
     * The sweep, at startup and every `checkStuckEvery`, over every idle
     * session whatever its age or how it got there, since the events that end
     * one are lost when the server restarts and a restart resets an idle
     * clock:
     *
     * - a run's session whose run is gone;
     * - a worker's session on work that is done;
     * - a reviewer's or researcher's whose last turn ended with a report that
     *   asks nothing and went out `reportedFor` ago (a newer one is the idle
     *   event's: it tells the coordinator first). A worker that can't be
     *   reached is tried again on the next pass, and its session ends once
     *   it has idled for an hour, since its coordinator has had the report.
     *
     * None of them ends while an open item is about it, a wake is stored for
     * it or something below it is busy. A worker whose idle was only a pause
     * is left until what it waits on is over or overdue, and then its
     * coordinator hears from it, unless it already has.
     */
    const sweepFinished = Effect.gen(function* () {
      const idle =
        yield* sql<Row>`SELECT * FROM sessions WHERE state = 'idle' AND role != 'coordinator'
        ORDER BY started_at, id`.pipe(Effect.orDie);

      yield* endGoneRunSessions(idle.filter((row) => row.owner_run !== null));

      const kept = yield* spared();

      for (const row of idle) {
        if (row.owner_run !== null || kept.has(row.id)) continue;

        if (yield* endIfWorkDone(row, kept)) continue;

        const idleAt = row.state_at ?? row.started_at;

        const reviews = endsAfterReport.includes(row.role);

        const paused = yield* hasKey(pausedKey(row));

        if (!paused && (!reviews || (yield* wasRead(row.id, idleAt)))) continue;

        const read = yield* lookAt(row);

        if (read === undefined) {
          // Its worker can't be asked: after an hour idle its coordinator has long had its report
          const now = DateTime.toEpochMillis(yield* DateTime.now);

          if (
            reviews &&
            now - DateTime.toEpochMillis(DateTime.makeUnsafe(idleAt)) >=
              Duration.toMillis(paused ? backgroundFor : unreadableFor) &&
            !(yield* busyBelow(row.id, false))
          )
            yield* endFinished(
              row,
              "its worker can't be reached and it has been idle for an hour",
            );

          continue;
        }

        if (read.message === undefined) continue;

        const message = read.message;

        if (yield* pausedOn(row, message)) {
          // Newly paused here, so its idle event was lost: heard now, as that would have
          if (yield* claimKey(pausedKey(row), row.id))
            yield* hearIdle(row, false);

          continue;
        }

        if (paused) {
          yield* sql`DELETE FROM session_says WHERE key = ${pausedKey(row)}`.pipe(
            Effect.orDie,
          );
          yield* hearIdle(row, true);

          continue;
        }

        if (endingOf(message) !== "report" || asksYou(message.text)) {
          yield* markRead(row.id, idleAt);

          continue;
        }

        if (yield* busyBelow(row.id, false)) continue;

        if (
          DateTime.toEpochMillis(yield* DateTime.now) - (read.activity ?? 0) <
          Duration.toMillis(reportedFor)
        )
          continue;

        yield* endFinished(row, "its report is in");
      }
    });

    yield* sweepFinished.pipe(
      logged("ending the sessions nothing needs any more"),
      Effect.andThen(
        followOwed().pipe(logged("moving sessions to a new list")),
      ),
      Effect.andThen(Effect.sleep(checkStuckEvery)),
      Effect.forever,
      Effect.forkScoped,
    );

    yield* runs.changes().pipe(
      Stream.filter(RunChange.guards.Ended),
      Stream.runForEach((change) =>
        endRunSessions(change.run).pipe(
          logged("ending the sessions of a finished run"),
        ),
      ),
      Effect.forkScoped,
    );

    // ---- workers idle across a restart ------------------------------------

    /**
     * A restart cuts off the turns that were running, and a worker's turn that
     * was waiting on a background run it started never hears of the end. Half
     * an hour after the server came up, a worker on work still in progress
     * that was there when it came up, has been idle since the restart (it
     * went idle before, or as its worker reconnected), isn't named by an open
     * item and whose last turn didn't end with a report is
     * told to carry on, once for each restart. A turn that goes idle again
     * with no report is flagged to its coordinator in `idleSaid`.
     */
    const nudgeRestarted = Effect.gen(function* () {
      const now = yield* DateTime.now;

      if (
        DateTime.toEpochMillis(now) - DateTime.toEpochMillis(bootedAt) <
        Duration.toMillis(restartedAfter)
      )
        return;

      const cutoff = DateTime.formatIso(
        DateTime.addDuration(bootedAt, reconnectedWithin),
      );

      // Only a session that was there when the server came up lost its turn to the restart
      const idle =
        yield* sql<Row>`SELECT * FROM sessions WHERE state = 'idle' AND role != 'coordinator'
        AND owner_run IS NULL AND owner_work IS NOT NULL AND started_at <= ${DateTime.formatIso(bootedAt)}
        AND COALESCE(state_at, started_at) <= ${cutoff}
        ORDER BY started_at, id`.pipe(Effect.orDie);

      const waiting = yield* waitedOn();

      for (const row of idle) {
        if (waiting.has(row.id)) continue;
        const key = `restart:${row.id}:${DateTime.formatIso(bootedAt)}`;

        const told = yield* sql<{
          readonly key: string;
        }>`SELECT key FROM session_says WHERE key = ${key}`.pipe(Effect.orDie);

        if (told.length > 0 || row.owner_work === null) continue;

        const open = yield* works
          .get({ work: decodeWorkId(row.owner_work) })
          .pipe(Effect.option);

        if (Option.isNone(open) || open.value.state !== "in-progress") continue;

        const looked = yield* lookAt(row);

        if (looked === undefined) continue;

        yield* claimKey(key, row.id);

        if (endingOf(looked.message) === "report") continue;

        nudged.add(row.id);
        yield* note(
          `Told ${row.title} to carry on: it has been idle since the server restarted`,
          row,
          "info",
          false,
        );
        yield* wake({
          session: decodeSessionId(row.id),
          reason: "check",
          message: carryOnText,
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => nudged.delete(row.id)).pipe(
              Effect.andThen(
                warn(
                  `Couldn't tell ${row.title} to carry on: ${error._tag}`,
                  decodeCoordinatorId(row.owner_coordinator),
                ),
              ),
            ),
          ),
        );
      }
    });

    yield* Effect.sleep(checkStuckEvery).pipe(
      Effect.andThen(
        nudgeRestarted.pipe(
          logged("telling workers to carry on after a restart"),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    yield* held.changes().pipe(
      Stream.runForEach((item) =>
        answered(item).pipe(
          Effect.andThen(opened(item)),
          Effect.andThen(closedCheckpoint(item)),
          logged("reacting to a held item"),
        ),
      ),
      Effect.forkScoped,
    );

    yield* works.changes().pipe(
      Stream.filter((item) => item.state === "done"),
      Stream.runForEach((item) =>
        endForDoneWork(item.id).pipe(
          Effect.andThen(checkpointCheck(item.coordinator)),
          logged("reacting to work that is done"),
        ),
      ),
      Effect.forkScoped,
    );

    /**
     * The live sessions on a work that moved go with it, and one that a
     * session of the old coordinator started answers to the new one's.
     */
    const followWork = Effect.fnUntraced(function* (
      work: WorkId,
      coordinator: CoordinatorId,
    ) {
      const rows =
        yield* sql<Row>`SELECT * FROM sessions WHERE owner_work = ${work} AND owner_coordinator != ${coordinator}
        AND role != 'coordinator' AND state != 'ended' AND queued IS NOT 1 ORDER BY started_at, id`.pipe(
          Effect.orDie,
        );

      for (const row of rows) {
        const { parent } = toOwner(row);

        const above = parent === undefined ? undefined : yield* rowOf(parent);

        if (
          above?.role === "coordinator" &&
          above.owner_coordinator === row.owner_coordinator
        ) {
          const under = (yield* coordinators
            .get({ coordinator })
            .pipe(Effect.orDie)).session;

          yield* sql`UPDATE sessions SET parent = ${under ?? null},
            owner = ${under === undefined ? sql`json_remove(owner, '$.parent')` : sql`json_set(owner, '$.parent', ${under})`}
            WHERE id = ${row.id}`.pipe(Effect.orDie);
        }

        yield* moveOwner(decodeSessionId(row.id), coordinator);
      }
    });

    yield* works.changes().pipe(
      Stream.runForEach((item) =>
        followWork(item.id, item.coordinator).pipe(
          logged("moving a work's sessions with it"),
        ),
      ),
      Effect.forkScoped,
    );

    // A retired coordinator's waiting starts move on at once
    yield* coordinators.changes().pipe(
      Stream.filter(
        (change) =>
          Predicate.isTagged(change, "Coordinator") &&
          change.coordinator.state === "retired",
      ),
      Stream.runForEach(() =>
        drainQueued.pipe(logged("handing on a retired coordinator's starts")),
      ),
      Effect.forkScoped,
    );

    // A coordinator taking a session is when a waiting answer can go
    yield* coordinators.changes().pipe(
      Stream.filter((change) => Predicate.isTagged(change, "Coordinator")),
      Stream.runForEach(() => tellWaiting.pipe(logged("telling kept answers"))),
      Effect.forkScoped,
    );

    yield* coordinators.changes().pipe(
      Stream.runForEach((change) =>
        Predicate.isTagged(change, "Coordinator")
          ? withdrawUnreachable(change.coordinator.id).pipe(
              logged("taking back what said a coordinator can't be woken"),
            )
          : Effect.void,
      ),
      Effect.forkScoped,
    );

    yield* channel.changes.pipe(
      Stream.filter((change) => change.connected),
      Stream.runForEach((change) =>
        deliverTo(change.machine).pipe(
          logged("delivering stored wakes"),
          Effect.andThen(
            followOwed(change.machine).pipe(
              logged("moving sessions to a new list"),
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    // ---- sleeping coordinators ------------------------------------------

    /** What still needs the coordinator's session, so it can't sleep yet. */
    const busy = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      current: Row,
      idleFor: Duration.Duration | undefined,
    ): Effect.fn.Return<CannotSleep["reason"] | undefined> {
      if (current.queued === 1) return "queued-starts";

      if (idleFor !== undefined) {
        const since = DateTime.toEpochMillis(
          DateTime.makeUnsafe(current.state_at ?? current.started_at),
        );

        if (
          current.state !== "idle" ||
          DateTime.toEpochMillis(yield* DateTime.now) - since <
            Duration.toMillis(idleFor)
        )
          return "not-idle";
      }

      // Its own subagents go with it, unless one is still working
      const own = new Set(
        (yield* subagentsOf(current)).map((subagent) => subagent.id),
      );

      const others = (yield* sql<Row>`SELECT * FROM sessions
        WHERE owner_coordinator = ${coordinator} AND role != 'coordinator'
        AND state != 'ended'`.pipe(Effect.orDie)).filter(
        (row) => !own.has(row.id),
      );

      if (others.some((row) => row.queued === 1)) return "queued-starts";

      if (others.length > 0 || (yield* busyBelow(current.id, false)))
        return "live-workers";

      const permissions = yield* held.list({
        kinds: ["permission"],
        states: ["open"],
        area: "all",
      });

      if (
        permissions.some(
          (item) => item.withCoordinator?.coordinator === coordinator,
        )
      )
        return "open-permissions";

      const pending = yield* sql<{ readonly id: string }>`SELECT w.id
        FROM session_wakes w JOIN sessions s ON s.id = w.session
        WHERE s.owner_coordinator = ${coordinator} AND s.role = 'coordinator'
        LIMIT 1`.pipe(Effect.orDie);

      // Held items still being gathered are about to wake it
      return pending.length > 0 || gathering.has(coordinator)
        ? "pending-wakes"
        : undefined;
    });

    const sleepSession = Effect.fnUntraced(function* (
      input: Sleep,
    ): Effect.fn.Return<SleepOutcome> {
      const current = yield* liveSessionOf(input.coordinator);

      if (current === undefined) {
        // One whose session is already gone can still be woken from it
        if ((yield* currentSessionOf(input.coordinator)) === undefined)
          return { busy: "not-running" };

        if (input.idleFor !== undefined) return { busy: "not-idle" };

        yield* input.mark;

        return { busy: undefined, rest: Effect.void };
      }

      const ended: Ended = {
        by: "upkeep",
        reason: `sleeping (${input.reason})`,
      };

      // Under `state`, so a wake is either seen here or finds the session ended
      const refused = yield* state.withPermits(1)(
        Effect.gen(function* () {
          const row = yield* rowOf(current.id);

          if (row === undefined || row.state === "ended")
            return "not-running" as const;

          const reason = yield* busy(input.coordinator, row, input.idleFor);

          if (reason !== undefined) return reason;

          yield* input.mark;

          const at = yield* nowIso;

          yield* sql`UPDATE sessions SET state = 'ended', ended_at = ${at},
            state_at = ${at}, ended = ${encodeJson(ended)}
            WHERE id = ${row.id}`.pipe(Effect.orDie);

          return undefined;
        }),
      );

      if (refused !== undefined) return { busy: refused };

      const rest = Effect.gen(function* () {
        for (const subagent of yield* subagentsOf(current))
          yield* endOne(subagent, ended, false);

        // `current` still reads as live, so all that follows an end is done
        yield* markEnded(current, ended);
        yield* note(`Archived ${current.title}: sleeping`, current);
        yield* inTime(current, stopInOpenCode(current));
      });

      return { busy: undefined, rest };
    });

    yield* hooks.registerSessions({
      sleep: sleepSession,
      cooled: cooledNow(),
      session: (id) =>
        rowOf(id).pipe(
          Effect.map((row) => (row === undefined ? undefined : toSession(row))),
        ),
      wake: (input) =>
        tryWakeCoordinator(
          input.coordinator,
          input.reason,
          input.message,
          input.files,
          input.startsFresh,
          input.checkpoint,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              "Sessions: waking a coordinator failed",
              cause,
            ).pipe(Effect.as(false)),
          ),
        ),
      settleFresh: (input) =>
        settleFresh(input).pipe(
          Effect.map(logged("settling a fresh session")),
          Effect.catchCause((cause) =>
            Effect.logError(
              "Sessions: settling a fresh session failed",
              cause,
            ).pipe(Effect.as(Effect.void)),
          ),
        ),
      startFresh: (input) =>
        Effect.gen(function* () {
          const replaced =
            input.replaces === undefined
              ? undefined
              : yield* freshFrom(
                  { session: input.replaces, handover: input.handover },
                  false,
                  input.files,
                  input.commit,
                ).pipe(
                  Effect.catchTag("SessionNotFound", () =>
                    Effect.succeed(undefined),
                  ),
                );

          if (replaced !== undefined) return replaced;

          return yield* startWith(
            {
              title: yield* coordinatorTitle(input.coordinator),
              role: "coordinator",
              why: `Fresh session (${input.reason})`,
              prompt: input.handover,
              coordinator: input.coordinator,
            },
            input.files,
            input.commit,
          ).pipe(
            Effect.catchTags({
              WorkNotFound: (error) =>
                Effect.fail(
                  new LinkFailed({
                    reason: "work-unknown",
                    message: `${error.work} isn't known`,
                  }),
                ),
              CoordinatorNotFound: () =>
                Effect.fail(
                  new LinkFailed({
                    reason: "coordinator-unknown",
                    message: refusalText["coordinator-unknown"],
                  }),
                ),
            }),
          );
        }),
    });

    yield* pruneKeys;
    yield* Effect.yieldNow;
    yield* catchUpAnswers.pipe(logged("catching up answers"));

    // ---- what tries the waiting starts again ----------------------------

    yield* Queue.take(nudge).pipe(
      Effect.andThen(drainQueued.pipe(logged("starting what's waiting"))),
      Effect.forever,
      Effect.forkScoped,
    );

    // A machine says it's connected just before it says how loaded it is, so let the two arrive
    yield* machines.changes().pipe(
      Stream.filter((all) => all.some(canTakeWork)),
      Stream.debounce("2 seconds"),
      Stream.runForEach(() => drainSoon),
      Effect.forkScoped,
    );

    yield* Effect.sleep(retryQueuedEvery).pipe(
      Effect.andThen(drainSoon),
      Effect.forever,
      Effect.forkScoped,
    );

    // Those left waiting when the server stopped
    yield* drainSoon;

    const relocate = Effect.fn("Sessions.relocate")(function* (
      placement: Placement,
    ) {
      const known = yield* rowOf(placement.session);

      if (
        known === undefined ||
        known.queued === 1 ||
        known.state === "ended" ||
        (known.machine === placement.machine &&
          known.runner === placement.runner &&
          known.directory === placement.directory)
      )
        return;

      yield* sql`UPDATE sessions SET machine = ${placement.machine}, runner = ${placement.runner},
        directory = ${placement.directory} WHERE id = ${known.id} AND state != 'ended'`.pipe(
        Effect.orDie,
      );

      yield* publish(known.id);
    });

    /** Picks where a session that's leaving `from` carries on, within its coordinator's list. */
    const placeAway = Effect.fnUntraced(function* (
      id: SessionId,
      from: MachineId,
      avoid: ReadonlyArray<MachineId>,
    ) {
      const row = yield* rowOf(id);

      if (row === undefined) return Option.none<MachineId>();

      const coordinator = yield* coordinators
        .get({ coordinator: decodeCoordinatorId(row.owner_coordinator) })
        .pipe(Effect.option);

      const { coordinatorMachine } = yield* infra.settings();

      const prefer = handOverList(
        Option.getOrUndefined(coordinator)?.workerMachines ?? [],
        from,
        coordinatorMachine,
      );

      if (prefer === undefined) return Option.none<MachineId>();

      return yield* machines
        .place(
          {
            kind: "session",
            runner: "headless",
            tools: ["opencode"],
            takesHandovers: true,
            without: [from, ...avoid],
            ...(prefer.length > 0 && { prefer }),
          },
          yield* liveByMachine,
          { reserve: true },
        )
        .pipe(
          Effect.map(Option.some),
          Effect.catchTag("NoMachine", () =>
            Effect.succeed(Option.none<MachineId>()),
          ),
        );
    });

    /** A session being handed over has left its prompts behind: the copy asks again. */
    const leftBehind = Effect.fnUntraced(function* (id: SessionId) {
      const open = yield* held.list({
        kinds: ["permission"],
        states: ["open"],
        area: "all",
      });

      for (const item of open)
        if (item.about.session === id)
          yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
    });

    /** A move of these sessions is over, so what was kept for them can go. */
    const settled = Effect.fnUntraced(function* (
      ids: ReadonlyArray<SessionId>,
    ) {
      for (const id of ids) {
        yield* publish(id);
        // What a saved list owed it while it was away, without holding up the landing
        yield* moveOwed(id).pipe(Effect.forkIn(scope));
        yield* deliverStored(id);
      }
    });

    return Context.make(
      Service,
      Service.of({
        start,
        get,
        list,
        ownerOf,
        subagentModels,
        link,
        wake,
        compact,
        fresh,
        end,
        interrupt,
        rename,
        focus,
        models,
        setModel,
        observe,
        failed,
        scriptStuck,
        leftOvers,
        stopLeft,
        nudgeFailed,
        recordMedia,
        transcript,
        message,
        follow,
        say,
        catalog,
        command,
        search,
        changes: () => Stream.fromPubSub(pubsub),
      }),
    ).pipe(
      Context.add(
        Relocation,
        Relocation.of({
          relocate,
          republish: (session) => publish(session),
          placeAway,
          leftBehind,
          settled,
          sentTo,
        }),
      ),
      Context.add(ListChanges, ListChanges.of({ follow: followLists })),
    );
  }),
);
