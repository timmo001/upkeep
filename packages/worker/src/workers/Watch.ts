/**
 * Watches the coordinator agents' own sessions and the workers they started
 * (headless on this machine's OpenCode service, or in Herdr panes here and on
 * other machines). It keeps its own persisted list of working sessions so an
 * OpenCode restart doesn't leave them stranded, nudges idle-but-unfinished
 * workers in place in their own session (never starting a new one), tells you
 * when a nudge doesn't take, and wakes a coordinator over OpenCode's API when
 * a worker moves to blocked, done, failed or gone. Several coordinators can
 * run at once: each wake goes to the coordinator linked to the worker's task,
 * and only to the newest one when the task has none.
 */
import type { Domain } from "@upkeep/api";
import {
  Config,
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { isMarked } from "./Headless";
import type { PaneWorker, WorkerState } from "./Panes";

/** How long a worker stays idle before it's nudged as stuck. */
export const idlePatienceMillis = 30_000;

/** How long after a nudge a session has to become working before it's reported stuck. */
export const nudgeVerifyMillis = 30_000;

/** How many of the newest OpenCode sessions are read per pass. */
const sessionLimit = 200;

/** The agent name the general coordinator session runs as. */
const coordinatorAgent = "coordinator";

/** OpenCode's registration of its background service. */
const ServiceRegistration = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.optionalKey(Schema.String),
  }),
);

export const SessionOutcome = Schema.Literals([
  "succeeded",
  "failed",
  "interrupted",
]);

export type SessionOutcome = typeof SessionOutcome.Type;

const SessionInfo = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  outcome: Schema.optionalKey(Schema.NullOr(SessionOutcome)),
  location: Schema.optionalKey(
    Schema.Struct({ directory: Schema.optionalKey(Schema.String) }),
  ),
  time: Schema.optionalKey(
    Schema.Struct({
      created: Schema.optionalKey(Schema.Number),
      updated: Schema.optionalKey(Schema.Number),
      busy: Schema.optionalKey(Schema.Number),
      idle: Schema.optionalKey(Schema.Number),
      archived: Schema.optionalKey(Schema.Number),
    }),
  ),
  metadata: Schema.optionalKey(Schema.Unknown),
});

export type SessionInfo = typeof SessionInfo.Type;

const SessionList = Schema.Struct({ data: Schema.Array(SessionInfo) });

const ActiveSessions = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Unknown),
});

const Forms = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

/**
 * The worker state the watcher acts on: every `WorkerState` plus `failed` for
 * a headless OpenCode session whose turn ended with `outcome: "failed"`.
 */
export type ObservedState = WorkerState | "failed";

/** A worker observed on one pass of the watcher. */
export interface ObservedWorker {
  readonly key: string;
  readonly mode: "headless" | "pane";
  readonly session: string | null;
  readonly pane: string | null;
  readonly name: string | null;
  readonly machine: string | null;
  readonly title: string | null;
  readonly directory: string | null;
  readonly state: ObservedState;
  readonly outcome: SessionOutcome | null;
  readonly task: Domain.Task | null;
}

/** A coordinator's own OpenCode session on this machine, not archived. */
export interface CoordinatorSession {
  readonly session: string;
  readonly title: string | null;
  readonly directory: string | null;
  readonly working: boolean;
  readonly outcome: SessionOutcome | null;
}

/** A session that was actively working on OpenCode's service. */
export const WorkingSession = Schema.Struct({
  session: Schema.String,
  role: Schema.Literals(["coordinator", "worker"]),
  title: Schema.NullOr(Schema.String),
  directory: Schema.NullOr(Schema.String),
});

export interface WorkingSession extends Schema.Schema.Type<
  typeof WorkingSession
> {}

/**
 * Watcher state kept on disk so OpenCode and worker restarts never lose track
 * of which sessions were working or which Inbox replies were already handled.
 */
export const PersistedState = Schema.Struct({
  working: Schema.Array(WorkingSession),
  serviceUrl: Schema.NullOr(Schema.String),
  handledReplies: Schema.Record(Schema.String, Schema.String),
});

export interface PersistedState extends Schema.Schema.Type<
  typeof PersistedState
> {}

export const emptyPersisted: PersistedState = {
  working: [],
  serviceUrl: null,
  handledReplies: {},
};

const PersistedJson = Schema.fromJsonString(PersistedState);

export type NudgeTarget =
  | { readonly mode: "headless"; readonly session: string }
  | {
      readonly mode: "pane";
      readonly pane: string;
      readonly machine: string | null;
    };

export interface PendingNudge {
  readonly key: string;
  readonly nudgedAt: number;
  readonly target: NudgeTarget;
  readonly role: "coordinator" | "worker";
  readonly label: string;
  readonly session: string | null;
  readonly directory: string | null;
  readonly task: Domain.Task | null;
}

export interface NudgeAction {
  readonly key: string;
  readonly target: NudgeTarget;
  readonly role: "coordinator" | "worker";
  readonly label: string;
  readonly session: string | null;
  readonly directory: string | null;
  readonly task: Domain.Task | null;
  readonly prompt: string;
}

export interface FailedNudge {
  readonly key: string;
  readonly role: "coordinator" | "worker";
  readonly label: string;
  readonly session: string | null;
  readonly directory: string | null;
  readonly task: Domain.Task | null;
  readonly reason: string;
}

export interface CoordinatorUpdate {
  readonly worker: ObservedWorker;
  readonly from: ObservedState | null;
  readonly to: ObservedState;
}

/** In-memory state carried from one watcher pass to the next. */
export interface WatcherMemory {
  readonly seeded: boolean;
  readonly lastWorkers: ReadonlyMap<string, ObservedWorker>;
  readonly idleSince: ReadonlyMap<string, number>;
  readonly pendingNudges: ReadonlyMap<string, PendingNudge>;
  readonly nudgeFailed: ReadonlySet<string>;
  readonly serviceWasDown: boolean;
}

export const emptyMemory: WatcherMemory = {
  seeded: false,
  lastWorkers: new Map(),
  idleSince: new Map(),
  pendingNudges: new Map(),
  nudgeFailed: new Set(),
  serviceWasDown: false,
};

/** One snapshot of OpenCode, Herdr and open tasks for `evaluate`. */
export interface Snapshot {
  readonly openCodeUp: boolean;
  readonly serviceUrl: string | null;
  /** Every coordinator session, newest updated first. */
  readonly coordinators: ReadonlyArray<CoordinatorSession>;
  readonly workers: ReadonlyArray<ObservedWorker>;
  /**
   * Non-archived OpenCode sessions seen on this pass (by session id), so a
   * working session outside `workers` can still be checked after a restart.
   */
  readonly openCodeSessions: ReadonlyMap<
    string,
    { readonly active: boolean; readonly outcome: SessionOutcome | null }
  >;
  /**
   * Pane machines that answered on this pass (`null` for this machine). A
   * machine missing here wasn't reachable, so its previous workers are kept.
   */
  readonly reachableMachines: ReadonlySet<string | null>;
}

/** Stable key for a headless session. */
export const sessionKey = (session: string) => `session:${session}`;

/** Stable key for a pane worker. */
export const paneKey = (machine: string | null, ref: string) =>
  `pane:${machine ?? "local"}:${ref}`;

/** Human-readable label for a worker. */
export const workerLabel = (worker: {
  readonly title: string | null;
  readonly name: string | null;
  readonly pane: string | null;
  readonly session: string | null;
  readonly machine: string | null;
}) => {
  const name =
    worker.title?.trim() ||
    worker.name ||
    worker.pane ||
    worker.session ||
    "worker";

  const where =
    worker.pane !== null
      ? worker.machine === null
        ? (worker.name ?? worker.pane)
        : `${worker.name ?? worker.pane} on ${worker.machine}`
      : worker.session;

  return where !== null && where !== name ? `${name} (${where})` : name;
};

/** The remote Herdr machines referenced by open tasks' pane links. */
export const remoteMachines = (
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<string> => [
  ...new Set(
    tasks.flatMap((task) =>
      task.links.flatMap((link) =>
        link.kind === "pane" && link.machine !== null ? [link.machine] : [],
      ),
    ),
  ),
];

/** Match a headless session to its open task, if linked. */
export const taskForSession = (
  tasks: ReadonlyArray<Domain.Task>,
  session: string,
): Domain.Task | null =>
  tasks.find((task) =>
    task.links.some(
      (link) =>
        link.kind === "session" &&
        link.ref === session &&
        link.machine === null,
    ),
  ) ?? null;

/** Match a pane worker to its open task, if linked. */
export const taskForPane = (
  tasks: ReadonlyArray<Domain.Task>,
  worker: PaneWorker,
): Domain.Task | null =>
  tasks.find((task) =>
    task.links.some(
      (link) =>
        (link.kind === "pane" &&
          link.machine === worker.machine &&
          (link.ref === worker.pane ||
            (worker.name !== null && link.ref === worker.name))) ||
        (worker.session !== null &&
          link.kind === "session" &&
          link.ref === worker.session &&
          link.machine === worker.machine),
    ),
  ) ?? null;

/**
 * The panes on `machine` that open tasks link to but its connector didn't
 * list, such as a Claude Code, Pi or Codex agent taken on, which the
 * connector doesn't know as one of Upkeep's own.
 */
export const unlistedPaneLinks = (
  tasks: ReadonlyArray<Domain.Task>,
  machine: string | null,
  listed: ReadonlyArray<PaneWorker>,
): ReadonlyArray<{ readonly pane: string; readonly machine: string | null }> =>
  [
    ...new Set(
      tasks.flatMap((task) =>
        task.links.flatMap((link) =>
          link.kind === "pane" &&
          link.machine === machine &&
          !listed.some(
            (worker) => worker.pane === link.ref || worker.name === link.ref,
          )
            ? [link.ref]
            : [],
        ),
      ),
    ),
  ].map((pane) => ({ pane, machine }));

/** The first Inbox thread linked to a task, if any. */
export const taskThread = (task: Domain.Task | null): string | null =>
  task?.links.find((link) => link.kind === "thread")?.ref ?? null;

/**
 * A task's own coordinator: the newest-linked of its session links that is a
 * coordinator session here and not archived (`worker_start` and
 * `swarm_start` link the calling coordinator), or none.
 */
export const taskCoordinator = (
  task: Domain.Task | null,
  coordinators: ReadonlyArray<CoordinatorSession>,
): string | null => {
  if (task === null) return null;

  const live = new Set(coordinators.map((coordinator) => coordinator.session));

  // Of two linked at the same moment, the later link wins
  return (
    task.links
      .filter(
        (link) =>
          link.kind === "session" &&
          link.machine === null &&
          live.has(link.ref),
      )
      .toReversed()
      .toSorted((a, b) => b.at - a.at)[0]?.ref ?? null
  );
};

/**
 * The coordinator a wake about a task goes to: the task's own, else the
 * newest coordinator, or none when no coordinator is open.
 */
export const wakeTarget = (
  task: Domain.Task | null,
  coordinators: ReadonlyArray<CoordinatorSession>,
): string | null =>
  taskCoordinator(task, coordinators) ?? coordinators[0]?.session ?? null;

/** One coordinator's share of a pass's worker updates and failed nudges. */
export interface CoordinatorWake {
  readonly session: string;
  readonly updates: ReadonlyArray<CoordinatorUpdate>;
  readonly failedNudges: ReadonlyArray<FailedNudge>;
}

/**
 * Group a pass's worker updates and failed worker nudges by the coordinator
 * each goes to, so each coordinator is woken once with only its own.
 */
export const routeWorkerWakes = (
  coordinators: ReadonlyArray<CoordinatorSession>,
  updates: ReadonlyArray<CoordinatorUpdate>,
  failedNudges: ReadonlyArray<FailedNudge>,
): ReadonlyArray<CoordinatorWake> => {
  const bySession = new Map<
    string,
    { updates: Array<CoordinatorUpdate>; failedNudges: Array<FailedNudge> }
  >();

  const share = (session: string) => {
    const known = bySession.get(session);

    if (known !== undefined) return known;

    const fresh = { updates: [], failedNudges: [] };

    bySession.set(session, fresh);

    return fresh;
  };

  for (const update of updates) {
    const session = wakeTarget(update.worker.task, coordinators);

    if (session !== null) share(session).updates.push(update);
  }

  for (const failed of failedNudges) {
    const session = wakeTarget(failed.task, coordinators);

    if (session !== null) share(session).failedNudges.push(failed);
  }

  return [...bySession].map(([session, wake]) => ({ session, ...wake }));
};

/**
 * The sessions linked to open tasks that aren't open coordinators or workers
 * themselves: coordinators archived since, whose Inbox threads the task's
 * open coordinator, or else the newest, inherits. Their replies are read so a
 * thread only they sent in still wakes someone. None when no coordinator is
 * open.
 */
export const formerCoordinators = (
  tasks: ReadonlyArray<Domain.Task>,
  coordinators: ReadonlyArray<CoordinatorSession>,
  workerSessions: ReadonlySet<string>,
): ReadonlyArray<string> => {
  if (coordinators.length === 0) return [];

  const live = new Set(coordinators.map((one) => one.session));

  return [
    ...new Set(
      tasks.flatMap((task) =>
        task.links.flatMap((link) =>
          link.kind === "session" &&
          link.machine === null &&
          !live.has(link.ref) &&
          !workerSessions.has(link.ref)
            ? [link.ref]
            : [],
        ),
      ),
    ),
  ];
};

/** An unread reply from the person in one Inbox thread. */
export interface UnreadReply {
  readonly threadId: string;
  readonly subject: string | null;
  readonly replyId: string;
}

/** The unread replies in the threads one coordinator sent in. */
export interface CoordinatorUnread {
  readonly coordinator: string;
  readonly replies: ReadonlyArray<UnreadReply>;
}

/** One coordinator's share of the Inbox replies to wake it for. */
export interface ReplyWake {
  readonly session: string;
  readonly replies: ReadonlyArray<UnreadReply>;
}

/**
 * Route unread Inbox replies: a thread linked to a task goes to the task's own
 * coordinator, any other to the newest coordinator that sent in it, else the
 * newest coordinator. Each thread goes to one coordinator, with its newest
 * reply.
 */
export const routeReplies = (
  coordinators: ReadonlyArray<CoordinatorSession>,
  tasks: ReadonlyArray<Domain.Task>,
  unread: ReadonlyArray<CoordinatorUnread>,
): ReadonlyArray<ReplyWake> => {
  const threads = new Map<
    string,
    { reply: UnreadReply; askers: Set<string> }
  >();

  for (const { coordinator, replies } of unread) {
    for (const reply of replies) {
      const known = threads.get(reply.threadId);

      if (known === undefined) {
        threads.set(reply.threadId, { reply, askers: new Set([coordinator]) });
      } else {
        known.askers.add(coordinator);

        if (reply.replyId > known.reply.replyId) known.reply = reply;
      }
    }
  }

  const bySession = new Map<string, Array<UnreadReply>>();

  for (const [threadId, { reply, askers }] of threads) {
    const task =
      tasks.find((one) =>
        one.links.some(
          (link) => link.kind === "thread" && link.ref === threadId,
        ),
      ) ?? null;

    const session =
      taskCoordinator(task, coordinators) ??
      coordinators.find((coordinator) => askers.has(coordinator.session))
        ?.session ??
      coordinators[0]?.session ??
      null;

    if (session === null) continue;

    bySession.set(session, [...(bySession.get(session) ?? []), reply]);
  }

  return [...bySession].map(([session, replies]) => ({ session, replies }));
};

/** Classify a headless OpenCode session into `ObservedState`. */
export const headlessStateOf = (input: {
  readonly archived: boolean;
  readonly active: boolean;
  readonly waiting: boolean;
  readonly outcome: SessionOutcome | null;
}): ObservedState => {
  if (input.archived) return "gone";

  if (input.waiting) return "blocked";

  if (input.active) return "working";

  if (input.outcome === "failed") return "failed";

  if (input.outcome === "succeeded") return "done";

  return "idle";
};

/** Nudge prompt sent to a quiet worker in place. */
export const quietWorkerPrompt =
  "You went idle before finishing your task. Check where you left off and carry on.";

/** Nudge prompt sent to a worker cut off by an OpenCode restart. */
export const restartWorkerPrompt =
  "OpenCode restarted while you were working. Check where you left off and carry on.";

/** Nudge prompt sent to the coordinator cut off by an OpenCode restart. */
export const restartCoordinatorPrompt =
  "OpenCode restarted while you were working. Check your open tasks, their Inbox threads and their workers, and carry on.";

/** Prompt waking the coordinator when workers changed state. */
export const coordinatorWakePrompt = (
  updates: ReadonlyArray<CoordinatorUpdate>,
  failedNudges: ReadonlyArray<FailedNudge>,
): string => {
  const lines: Array<string> = ["Worker update:"];

  for (const update of updates) {
    const label = workerLabel(update.worker);

    const taskPart =
      update.worker.task === null
        ? ""
        : ` (task ${update.worker.task.id}: ${update.worker.task.title})`;

    lines.push(`- ${label}: ${update.to}${taskPart}`);
  }

  for (const failed of failedNudges) {
    const taskPart =
      failed.task === null
        ? ""
        : ` (task ${failed.task.id}: ${failed.task.title})`;

    lines.push(
      `- ${failed.label}: nudge did not take (${failed.reason})${taskPart}`,
    );
  }

  lines.push(
    "Inspect each changed worker with `worker_read` or `worker` and update its task.",
  );

  return lines.join("\n");
};

/** Prompt waking the coordinator when the person replied in the Inbox. */
export const coordinatorReplyPrompt = (
  threads: ReadonlyArray<{
    readonly threadId: string;
    readonly subject: string | null;
  }>,
): string => {
  const listed = threads
    .map((thread) =>
      thread.subject
        ? `${thread.threadId} (${thread.subject})`
        : thread.threadId,
    )
    .join(", ");

  return `The person replied in the Plannotator Inbox: ${listed}. Read the unread thread${threads.length === 1 ? "" : "s"} with \`read_thread\` and carry on.`;
};

/** Inbox notice posted to the person when a nudge doesn't take. */
export const failedNudgeMessage = (failed: FailedNudge): string => {
  const taskPart =
    failed.task === null ? "" : ` on task "${failed.task.title}"`;

  const sessionPart =
    failed.session !== null && failed.directory !== null
      ? ` · session \`${failed.session}\` in \`${failed.directory}\``
      : "";

  const subject =
    failed.role === "coordinator"
      ? "Coordinator didn't wake"
      : "Worker didn't wake";

  return `**${subject}:** ${failed.label}${taskPart} didn't resume after an in-place nudge (${failed.reason}).${sessionPart}`;
};

const wakesCoordinator = (state: ObservedState) =>
  state === "blocked" || state === "done" || state === "failed";

export interface EvaluationResult {
  readonly memory: WatcherMemory;
  readonly persisted: PersistedState;
  readonly nudges: ReadonlyArray<NudgeAction>;
  readonly failedNudges: ReadonlyArray<FailedNudge>;
  readonly coordinatorUpdates: ReadonlyArray<CoordinatorUpdate>;
  readonly handovers: ReadonlyArray<Handover>;
}

/** A worker that moved from one coordinator to another, for the old one to be told. */
export interface Handover {
  readonly worker: ObservedWorker;
  /** The coordinator that followed it, on this machine. */
  readonly from: string;
  /** The coordinator that follows it now, a session on some machine. */
  readonly to: string;
}

/**
 * The coordinator that follows a worker under its task, when it isn't one
 * here: the newest session linked to the task that isn't a worker.
 */
const otherOwner = (
  worker: ObservedWorker,
  workerSessions: ReadonlySet<string>,
): string | null =>
  worker.task?.links
    .filter(
      (link) =>
        link.kind === "session" &&
        link.ref !== worker.session &&
        !workerSessions.has(link.ref),
    )
    .toReversed()
    .toSorted((a, b) => b.at - a.at)[0]?.ref ?? null;

/**
 * The line a coordinator is sent when a worker it followed is taken on by
 * another coordinator, naming which one has it and under which task.
 */
export const handoverPrompt = (handovers: ReadonlyArray<Handover>): string =>
  [
    "Handed over:",
    ...handovers.map(
      ({ worker, to }) =>
        `- ${workerLabel(worker)} is now followed by coordinator ${to}${
          worker.task === null
            ? ""
            : ` on task ${worker.task.id}: ${worker.task.title}`
        }`,
    ),
    "You don't follow it any more; leave it alone.",
  ].join("\n");

/** Group handovers by the coordinator that lost the worker, each told once. */
export const routeHandovers = (
  handovers: ReadonlyArray<Handover>,
): ReadonlyArray<{
  readonly session: string;
  readonly handovers: ReadonlyArray<Handover>;
}> =>
  [...Map.groupBy(handovers, (each) => each.from)].map(
    ([session, grouped]) => ({ session, handovers: grouped }),
  );

/**
 * Pure pass evaluation: given previous memory, persisted state, the new
 * snapshot and the current time, return the next memory, next persisted state,
 * and every nudge, failed-nudge notice and coordinator wake to perform.
 */
export const evaluate = (
  memory: WatcherMemory,
  persisted: PersistedState,
  snapshot: Snapshot,
  now: number,
): EvaluationResult => {
  const workersByKey = new Map(
    snapshot.workers.map((worker) => [worker.key, worker] as const),
  );

  const coordinatorsByKey = new Map(
    snapshot.coordinators.map(
      (coordinator) => [sessionKey(coordinator.session), coordinator] as const,
    ),
  );

  const nextIdleSince = new Map(memory.idleSince);
  const nextPending = new Map(memory.pendingNudges);
  const nextFailed = new Set(memory.nudgeFailed);
  const nudgesByKey = new Map<string, NudgeAction>();
  const failedNudges: Array<FailedNudge> = [];
  const coordinatorUpdates: Array<CoordinatorUpdate> = [];
  const handovers: Array<Handover> = [];

  const workerSessions = new Set(
    snapshot.workers.flatMap((worker) =>
      worker.session === null ? [] : [worker.session],
    ),
  );

  const restarted =
    snapshot.openCodeUp &&
    (memory.serviceWasDown ||
      (persisted.serviceUrl !== null &&
        snapshot.serviceUrl !== null &&
        persisted.serviceUrl !== snapshot.serviceUrl));

  // 1. Check whether any pending nudges took or timed out
  for (const [key, pending] of memory.pendingNudges) {
    // Don't judge headless nudges while OpenCode itself is down
    if (pending.target.mode === "headless" && !snapshot.openCodeUp) continue;

    if (
      pending.target.mode === "pane" &&
      !snapshot.reachableMachines.has(pending.target.machine)
    )
      continue;

    const pendingCoordinator = coordinatorsByKey.get(key);

    const currentState: ObservedState | null =
      pendingCoordinator !== undefined
        ? pendingCoordinator.working
          ? "working"
          : "idle"
        : (workersByKey.get(key)?.state ??
          (pending.target.mode === "headless"
            ? snapshot.openCodeSessions.get(pending.target.session)?.active ===
              true
              ? "working"
              : snapshot.openCodeSessions.has(pending.target.session)
                ? "idle"
                : "gone"
            : "gone"));

    if (
      currentState === "working" ||
      currentState === "done" ||
      currentState === "blocked"
    ) {
      nextPending.delete(key);
      nextFailed.delete(key);

      continue;
    }

    if (
      currentState === "gone" ||
      currentState === "failed" ||
      now - pending.nudgedAt >= nudgeVerifyMillis
    ) {
      nextPending.delete(key);
      nextFailed.add(key);
      failedNudges.push({
        key,
        role: pending.role,
        label: pending.label,
        session: pending.session,
        directory: pending.directory,
        task: pending.task,
        reason: Match.value(currentState).pipe(
          Match.when("gone", () => "the session or pane is gone"),
          Match.when("failed", () => "the session failed"),
          Match.orElse(() => "still idle after nudging"),
        ),
      });
    }
  }

  // 2. Recover sessions that were working before OpenCode restarted or stopped mid-turn
  if (snapshot.openCodeUp) {
    for (const prev of persisted.working) {
      const key = sessionKey(prev.session);

      if (nextPending.has(key) || nextFailed.has(key)) continue;

      const coordinator = coordinatorsByKey.get(key);
      const worker = workersByKey.get(key) ?? null;
      const raw = snapshot.openCodeSessions.get(prev.session);

      // A coordinator archived since, or a session gone (archived or deleted)
      if (prev.role === "coordinator" && coordinator === undefined) continue;

      if (worker === null && coordinator === undefined && raw === undefined)
        continue;

      // Every coordinator that was working is nudged, not only the newest
      if (coordinator !== undefined) {
        if (coordinator.working) continue;

        const outcome = coordinator.outcome;
        const finished = outcome === "succeeded" || outcome === "failed";

        const cutOff =
          !finished &&
          (restarted || outcome === "interrupted" || outcome === null);

        if (!cutOff) continue;

        const label =
          coordinator.title ?? prev.title ?? `Coordinator (${prev.session})`;

        const target: NudgeTarget = { mode: "headless", session: prev.session };

        nudgesByKey.set(key, {
          key,
          target,
          role: "coordinator",
          label,
          session: prev.session,
          directory: coordinator.directory ?? prev.directory,
          task: null,
          prompt: restartCoordinatorPrompt,
        });
        nextPending.set(key, {
          key,
          nudgedAt: now,
          target,
          role: "coordinator",
          label,
          session: prev.session,
          directory: coordinator.directory ?? prev.directory,
          task: null,
        });

        continue;
      }

      const active =
        worker !== null ? worker.state === "working" : raw?.active === true;

      const blocked = worker !== null && worker.state === "blocked";
      const gone = worker !== null && worker.state === "gone";

      const done =
        worker !== null &&
        (worker.state === "done" || worker.state === "failed");

      if (active || blocked || gone || done) continue;

      const outcome = worker !== null ? worker.outcome : (raw?.outcome ?? null);
      const finished = outcome === "succeeded" || outcome === "failed";

      const cutOff =
        !finished &&
        (restarted || outcome === "interrupted" || outcome === null);

      if (!cutOff) continue;

      const label =
        worker !== null
          ? workerLabel(worker)
          : prev.title
            ? `${prev.title} (${prev.session})`
            : prev.session;

      const target: NudgeTarget = { mode: "headless", session: prev.session };

      nudgesByKey.set(key, {
        key,
        target,
        role: "worker",
        label,
        session: prev.session,
        directory: worker?.directory ?? prev.directory,
        task: worker?.task ?? null,
        prompt: restartWorkerPrompt,
      });
      nextPending.set(key, {
        key,
        nudgedAt: now,
        target,
        role: "worker",
        label,
        session: prev.session,
        directory: worker?.directory ?? prev.directory,
        task: worker?.task ?? null,
      });
    }
  }

  // 3. Detect quiet workers (idle without finishing) and worker state changes
  for (const worker of snapshot.workers) {
    const prev = memory.lastWorkers.get(worker.key) ?? null;

    // Taken on by another coordinator: the one that followed it is told once
    if (memory.seeded && prev !== null && worker.task !== null) {
      const before = taskCoordinator(prev.task, snapshot.coordinators);

      const after =
        taskCoordinator(worker.task, snapshot.coordinators) ??
        otherOwner(worker, workerSessions);

      if (before !== null && after !== null && before !== after)
        handovers.push({ worker, from: before, to: after });
    }

    if (worker.state === "working") {
      nextIdleSince.delete(worker.key);
      nextFailed.delete(worker.key);
      nextPending.delete(worker.key);
    } else if (worker.state === "idle") {
      const taskWorking = worker.task?.state === "working";
      const taskWaitingOnPerson = worker.task?.state === "needs-you";

      const interruptedHeadless =
        worker.mode === "headless" &&
        (worker.outcome === "interrupted" || worker.outcome === null);

      const wentIdleFromWorking = prev?.state === "working";

      const shouldNudge =
        !taskWaitingOnPerson &&
        (taskWorking || interruptedHeadless || wentIdleFromWorking);

      if (
        shouldNudge &&
        !nextPending.has(worker.key) &&
        !nextFailed.has(worker.key) &&
        !nudgesByKey.has(worker.key)
      ) {
        const firstIdle = nextIdleSince.get(worker.key) ?? now;

        nextIdleSince.set(worker.key, firstIdle);

        const immediate =
          worker.mode === "headless" && worker.outcome === "interrupted";

        if (immediate || now - firstIdle >= idlePatienceMillis) {
          const target: NudgeTarget =
            worker.mode === "headless"
              ? { mode: "headless", session: worker.session ?? "" }
              : {
                  mode: "pane",
                  pane: worker.name ?? worker.pane ?? "",
                  machine: worker.machine,
                };

          if (
            (target.mode === "headless" && target.session !== "") ||
            (target.mode === "pane" && target.pane !== "")
          ) {
            const label = workerLabel(worker);

            nudgesByKey.set(worker.key, {
              key: worker.key,
              target,
              role: "worker",
              label,
              session: worker.session,
              directory: worker.directory,
              task: worker.task,
              prompt: immediate ? restartWorkerPrompt : quietWorkerPrompt,
            });
            nextPending.set(worker.key, {
              key: worker.key,
              nudgedAt: now,
              target,
              role: "worker",
              label,
              session: worker.session,
              directory: worker.directory,
              task: worker.task,
            });
            nextIdleSince.delete(worker.key);
          }
        }
      }
    } else {
      nextIdleSince.delete(worker.key);
    }

    if (
      memory.seeded &&
      wakesCoordinator(worker.state) &&
      prev?.state !== worker.state
    ) {
      coordinatorUpdates.push({
        worker,
        from: prev?.state ?? null,
        to: worker.state,
      });
    }
  }

  // 4. Detect workers that vanished on reachable machines / OpenCode
  const nextLastWorkers = new Map<string, ObservedWorker>();

  for (const [key, prev] of memory.lastWorkers) {
    if (workersByKey.has(key)) continue;

    const reachable =
      prev.mode === "headless"
        ? snapshot.openCodeUp
        : snapshot.reachableMachines.has(prev.machine);

    if (!reachable) {
      // Keep last known state while its host/service isn't reachable
      nextLastWorkers.set(key, prev);

      continue;
    }

    nextIdleSince.delete(key);

    if (
      memory.seeded &&
      (prev.state === "working" ||
        prev.state === "blocked" ||
        prev.state === "idle")
    ) {
      coordinatorUpdates.push({
        worker: { ...prev, state: "gone" },
        from: prev.state,
        to: "gone",
      });
    }
  }

  for (const worker of snapshot.workers)
    nextLastWorkers.set(worker.key, worker);

  // 5. Update persisted working sessions list (kept intact while OpenCode is down)
  let nextWorking: ReadonlyArray<WorkingSession> = persisted.working;

  if (snapshot.openCodeUp) {
    const bySession = new Map<string, WorkingSession>();

    for (const coordinator of snapshot.coordinators) {
      if (coordinator.working) {
        bySession.set(coordinator.session, {
          session: coordinator.session,
          role: "coordinator",
          title: coordinator.title,
          directory: coordinator.directory,
        });
      }
    }

    for (const worker of snapshot.workers) {
      if (
        worker.mode === "headless" &&
        worker.session !== null &&
        worker.state === "working"
      ) {
        bySession.set(worker.session, {
          session: worker.session,
          role: "worker",
          title: worker.title,
          directory: worker.directory,
        });
      }
    }

    // Keep headless sessions with an in-flight nudge in the working list so a
    // second restart before they wake doesn't forget them
    for (const pending of nextPending.values()) {
      if (pending.target.mode !== "headless") continue;

      if (!bySession.has(pending.target.session)) {
        bySession.set(pending.target.session, {
          session: pending.target.session,
          role: pending.role,
          title: pending.label,
          directory: pending.directory,
        });
      }
    }

    nextWorking = [...bySession.values()];
  }

  return {
    memory: {
      seeded: true,
      lastWorkers: nextLastWorkers,
      idleSince: nextIdleSince,
      pendingNudges: nextPending,
      nudgeFailed: nextFailed,
      serviceWasDown: !snapshot.openCodeUp,
    },
    persisted: {
      working: nextWorking,
      serviceUrl: snapshot.openCodeUp
        ? snapshot.serviceUrl
        : persisted.serviceUrl,
      handledReplies: persisted.handledReplies,
    },
    nudges: [...nudgesByKey.values()],
    failedNudges,
    coordinatorUpdates,
    handovers,
  };
};

/** Where the persisted watcher state lives: `$UPKEEP_WATCHER_STATE` or `$XDG_STATE_HOME/upkeep/watcher-state.json`. */
const stateFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  return yield* Config.String("UPKEEP_WATCHER_STATE").pipe(
    Config.withDefault(path.join(stateHome, "upkeep", "watcher-state.json")),
  );
});

/** Load persisted watcher state, returning empty state when missing or unreadable. */
export const loadPersisted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const target = yield* stateFile;

  if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))))
    return emptyPersisted;

  return yield* fs.readFileString(target).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PersistedJson)),
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't read persisted watcher state", cause).pipe(
        Effect.as(emptyPersisted),
      ),
    ),
  );
});

/** Atomically save persisted watcher state. */
export const savePersisted = (state: PersistedState) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = yield* stateFile;
    const temporary = `${target}.tmp`;

    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(temporary, `${JSON.stringify(state)}\n`);
    yield* fs.rename(temporary, target);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't write persisted watcher state", cause),
    ),
  );

/** A client for this machine's OpenCode background service, or none when not registered. */
export const openCodeService = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  const file = path.join(stateHome, "opencode", "service.json");

  const registration = yield* fs
    .readFileString(file)
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ServiceRegistration)),
      Effect.option,
    );

  if (Option.isNone(registration)) return Option.none();

  const url = new URL(registration.value.url);

  if (url.hostname === "0.0.0.0" || url.hostname === "[::]")
    url.hostname = "127.0.0.1";

  const base = url.href.replace(/\/$/, "");
  const { password } = registration.value;

  const client = http.pipe(
    HttpClient.mapRequest((request) => {
      const based = HttpClientRequest.prependUrl(request, base);

      return password === undefined
        ? based
        : HttpClientRequest.basicAuth(based, "opencode", password);
    }),
    HttpClient.filterStatusOk,
  );

  return Option.some({ url: base, client });
});

/** Queue a prompt in an existing OpenCode session in place, starting it when idle. */
export const promptSession = (
  client: HttpClient.HttpClient,
  session: string,
  text: string,
) =>
  HttpClientRequest.post(
    `/api/session/${encodeURIComponent(session)}/prompt`,
  ).pipe(
    HttpClientRequest.bodyJsonUnsafe({ text }),
    client.execute,
    Effect.asVoid,
  );

/** Whether a session is a coordinator: a top-level session of the coordinator agent. */
export const isCoordinatorSession = (info: SessionInfo) =>
  info.agent === coordinatorAgent &&
  (info.parentID === undefined || info.parentID === null);

/**
 * Every unarchived coordinator session, newest updated first: the first is the
 * one woken for a worker or thread whose task has no coordinator of its own.
 */
export const coordinatorsOf = (
  sessions: ReadonlyArray<SessionInfo>,
  active: ReadonlySet<string>,
): ReadonlyArray<CoordinatorSession> =>
  sessions
    .filter(
      (info) => isCoordinatorSession(info) && info.time?.archived === undefined,
    )
    .toSorted((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
    .map((info) => ({
      session: info.id,
      title: info.title ?? null,
      directory: info.location?.directory ?? null,
      working: active.has(info.id),
      outcome: info.outcome ?? null,
    }));

/**
 * The sessions watched as workers: every one marked as an Upkeep worker, plus
 * any local session linked to an open task. A coordinator is never a worker:
 * `worker_start` links the coordinator that called it to the task too, and
 * would otherwise be reported to itself as a worker of each task it started.
 */
export const workerSessionsOf = (
  sessions: ReadonlyArray<SessionInfo>,
  tasks: ReadonlyArray<Domain.Task>,
) => {
  const linkedSessionIds = new Set(
    tasks.flatMap((task) =>
      task.links.flatMap((link) =>
        link.kind === "session" && link.machine === null ? [link.ref] : [],
      ),
    ),
  );

  return sessions.filter(
    (info) =>
      !isCoordinatorSession(info) &&
      (isMarked(info.metadata) || linkedSessionIds.has(info.id)),
  );
};

/**
 * Read the coordinator sessions, headless workers and active session map from
 * this machine's OpenCode background service.
 */
export const readOpenCode = (
  client: HttpClient.HttpClient,
  tasks: ReadonlyArray<Domain.Task>,
) =>
  Effect.gen(function* () {
    const getJson = <S extends Schema.Constraint>(
      schema: S,
      url: string,
      params: ReadonlyArray<readonly [string, string]> = [],
    ) =>
      client
        .get(url, { urlParams: params })
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)));

    const [listed, activeRaw] = yield* Effect.all(
      [
        getJson(SessionList, "/api/session", [
          ["limit", String(sessionLimit)],
          ["order", "desc"],
          ["archived", "false"],
        ]),
        getJson(ActiveSessions, "/api/session/active"),
      ],
      { concurrency: 2 },
    );

    const active = new Set(Object.keys(activeRaw.data));
    const coordinators = coordinatorsOf(listed.data, active);
    const workerInfos = workerSessionsOf(listed.data, tasks);

    const waiting = (session: string) =>
      getJson(Forms, `/api/session/${encodeURIComponent(session)}/form`).pipe(
        Effect.map(({ data }) => data.length > 0),
        Effect.orElseSucceed(() => false),
      );

    const workers: ReadonlyArray<ObservedWorker> = yield* Effect.forEach(
      workerInfos,
      (info) =>
        Effect.gen(function* () {
          const archived = info.time?.archived !== undefined;
          const isWaiting = archived ? false : yield* waiting(info.id);
          const outcome = info.outcome ?? null;

          return {
            key: sessionKey(info.id),
            mode: "headless" as const,
            session: info.id,
            pane: null,
            name: null,
            machine: null,
            title: info.title ?? null,
            directory: info.location?.directory ?? null,
            state: headlessStateOf({
              archived,
              active: active.has(info.id),
              waiting: isWaiting,
              outcome,
            }),
            outcome,
            task: taskForSession(tasks, info.id),
          };
        }),
      { concurrency: 4 },
    );

    const openCodeSessions = new Map(
      listed.data.map(
        (info) =>
          [
            info.id,
            { active: active.has(info.id), outcome: info.outcome ?? null },
          ] as const,
      ),
    );

    return { coordinators, workers, active, openCodeSessions };
  });

/** Convert a `PaneWorker` into an `ObservedWorker`, matching its open task if linked. */
export const fromPaneWorker = (
  worker: PaneWorker,
  tasks: ReadonlyArray<Domain.Task>,
): ObservedWorker => ({
  key: paneKey(worker.machine, worker.name ?? worker.pane),
  mode: "pane",
  session: worker.session,
  pane: worker.pane,
  name: worker.name,
  machine: worker.machine,
  title: worker.title,
  directory: worker.directory,
  state: worker.state,
  outcome: null,
  task: taskForPane(tasks, worker),
});
