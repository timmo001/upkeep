/**
 * Watches the coordinator agents' own sessions and the workers they started
 * or took on (headless on this machine's OpenCode service or another
 * machine's, or in hc terminals here and on other machines). Another machine's
 * headless workers are followed through `Follow` and nudged by that machine's
 * own watcher. It keeps its own persisted list of working sessions so an
 * OpenCode restart doesn't leave them stranded, nudges idle-but-unfinished
 * workers in place in their own session (never starting a new one), tells you
 * when a nudge doesn't take, and wakes a coordinator over OpenCode's API when
 * a worker moves to blocked, done, failed or gone. Several coordinators can
 * run at once: each wake goes to the coordinator linked to the worker's task,
 * and only to the newest one when the task has none. A worker waiting on a
 * question or a permission prompt is blocked. It also says when a long turn,
 * of any session, is due a check-in, and where the verdict goes.
 */
import { Domain } from "@upkeep/api";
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
import { CallFields } from "../PromptDetail";
import { isMarked } from "./Headless";
import { type PaneWorker, WorkerFailed, type WorkerState } from "./Panes";
import { SessionOutcome } from "./Shapes";

/** How long a worker stays idle before it's nudged as stuck. */
export const idlePatienceMillis = 30_000;

/** How long after a nudge a session has to become working before it's reported stuck. */
export const nudgeVerifyMillis = 30_000;

/** How many of the newest OpenCode sessions are read per pass. */
const sessionLimit = 200;

/** The agent name the general coordinator session runs as. */
const coordinatorAgent = "coordinator";

/**
 * OpenCode's registration of its background service. Its `id` and `pid` are
 * new each time the service starts, even when its address stays the same.
 */
const ServiceRegistration = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.optionalKey(Schema.String),
    id: Schema.optionalKey(Schema.String),
    pid: Schema.optionalKey(Schema.Int),
  }),
);

/** How long a worker can show working with no update and nothing running before its turn counts as dead. */
export const staleWorkingMillis = 30 * 60_000;

export { SessionOutcome };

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

/** One pending OpenCode permission request, as `permission.request.list` has it. */
const PermissionRequest = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  message: Schema.optionalKey(Schema.String),
  /** What the tool says about the call, such as its command line, path or destination. */
  metadata: Schema.optionalKey(CallFields),
  /** The rules an Always saves; none or empty when the tool asks every time. */
  save: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The tool call that asked, as OpenCode records it. */
  source: Schema.optionalKey(
    Schema.Struct({ messageID: Schema.String, id: Schema.String }),
  ),
});

export type PermissionRequest = typeof PermissionRequest.Type;

const Permissions = Schema.Struct({ data: Schema.Array(PermissionRequest) });

const Locations = Schema.Array(
  Schema.Struct({
    directory: Schema.String,
    workspaceID: Schema.optionalKey(Schema.String),
  }),
);

/**
 * Every permission prompt waiting on this machine's OpenCode service, each
 * with the place it waits in. Prompts live in the places the service has
 * loaded, so each is asked on its own. The watcher reads them for blocked
 * workers, and `Prompts` for Needs you.
 */
export const permissionRequests = (client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const locations = yield* client
      .get("/api/debug/location")
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Locations)));

    return (yield* Effect.forEach(
      locations,
      (location) =>
        client
          .get("/api/permission/request", {
            urlParams: {
              "location[directory]": location.directory,
              ...(location.workspaceID !== undefined && {
                "location[workspaceID]": location.workspaceID,
              }),
            },
          })
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Permissions)),
            Effect.map(({ data }) =>
              data.map((request) => ({
                ...request,
                directory: location.directory,
              })),
            ),
            // A place that can't be read, such as a removed worktree, has
            // none waiting rather than hiding every other place's
            Effect.orElseSucceed(
              (): ReadonlyArray<
                PermissionRequest & { directory: string }
              > => [],
            ),
          ),
      { concurrency: 4 },
    )).flat();
  });

/**
 * What a session waits on the person for, in words for a wake, or none: its
 * first pending permission request (what it asks to do, such as `bash: git
 * push`), else an open question. Either makes a worker blocked.
 */
export const blockedOn = (
  questions: number,
  permissions: ReadonlyArray<PermissionRequest>,
): string | null => {
  const [permission] = permissions;

  if (permission !== undefined) {
    const asked =
      permission.message?.trim() ||
      [permission.action, permission.resources.join(", ")]
        .filter((part) => part !== "")
        .join(": ");

    return `waiting on a permission prompt (${asked})`;
  }

  return questions > 0 ? "waiting on a question" : null;
};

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
  /** What a blocked headless worker waits on, from `blockedOn`; none for panes. */
  readonly waitingOn: string | null;
  readonly task: Domain.Task | null;
  /**
   * For a headless worker on this machine: when its turn started and its
   * session last changed (OpenCode's `time.busy` and `time.updated`), and
   * whether any process of OpenCode's service runs in its folder. None when
   * not known, such as for a pane or another machine's worker.
   */
  readonly activity?: {
    readonly since: number | null;
    readonly updated: number | null;
    readonly running: boolean | null;
  };
}

/** A coordinator's own OpenCode session on this machine, not archived. */
export interface CoordinatorSession {
  readonly session: string;
  readonly title: string | null;
  readonly directory: string | null;
  readonly working: boolean;
  readonly outcome: SessionOutcome | null;
  /** When its session last changed (OpenCode's `time.updated`), if known. */
  readonly updated?: number | null;
  /** Whether a shell command, such as a background run, runs in its folder. */
  readonly running?: boolean | null;
}

/**
 * How long a coordinator that went idle keeps its tasks off the stalled list:
 * it may have stopped their workers itself and be about to carry on.
 */
export const coordinatorQuietMillis = 10 * 60_000;

/**
 * Whether a coordinator is plainly still handling its tasks: working, running
 * a shell command or background run, or idle for less than
 * `coordinatorQuietMillis`.
 */
export const coordinatorHandling = (
  coordinator: CoordinatorSession,
  now: number,
) =>
  coordinator.working ||
  coordinator.running === true ||
  (coordinator.updated !== undefined &&
    coordinator.updated !== null &&
    now - coordinator.updated < coordinatorQuietMillis);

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
  /** The service's identity, its registration's `id` and `pid`, last seen. */
  serviceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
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

/** The state with these replies, `[key, reply]`, marked handled. */
export const withHandledReplies = (
  persisted: PersistedState,
  handled: ReadonlyArray<readonly [string, string]>,
): PersistedState =>
  handled.length === 0
    ? persisted
    : {
        working: persisted.working,
        serviceUrl: persisted.serviceUrl,
        serviceId: persisted.serviceId ?? null,
        handledReplies: {
          ...persisted.handledReplies,
          ...Object.fromEntries(handled),
        },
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
  /**
   * Its dead turn was interrupted first, so showing working doesn't prove it
   * took: its session has to change after the nudge.
   */
  readonly interrupted?: boolean;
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
  /** Interrupt the session's dead turn before sending the prompt. */
  readonly interrupt?: boolean;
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
  /** The last check-in of each running turn, by session. */
  readonly checkIns: ReadonlyMap<string, CheckInRecord>;
  /**
   * Working tasks nothing works on, by task id: since when, and whether
   * they've been flagged for this stranding yet.
   */
  readonly stranded: ReadonlyMap<string, StrandedRecord>;
}

/** When a working task was first seen with nothing working on it. */
export interface StrandedRecord {
  readonly since: number;
  readonly flagged: boolean;
}

export const emptyMemory: WatcherMemory = {
  seeded: false,
  lastWorkers: new Map(),
  idleSince: new Map(),
  pendingNudges: new Map(),
  nudgeFailed: new Set(),
  serviceWasDown: false,
  checkIns: new Map(),
  stranded: new Map(),
};

/** When a long turn gets its first check-in, and how often after that. */
export interface CheckInPolicy {
  readonly afterMillis: number;
  readonly everyMillis: number;
}

/** The default check-in policy: 30 minutes into a turn, then every 30 minutes. */
export const defaultCheckInPolicy: CheckInPolicy = {
  afterMillis: 30 * 60_000,
  everyMillis: 30 * 60_000,
};

/** A turn running on this machine's OpenCode service, which may get a check-in. */
export interface RunningTurn {
  readonly session: string;
  readonly title: string | null;
  readonly directory: string | null;
  /** When the turn started (OpenCode's `time.busy`). */
  readonly since: number;
  /** The session's open task, none for a coordinator or an unlinked session. */
  readonly task: Domain.Task | null;
}

/** When a turn last had a check-in. */
export interface CheckInRecord {
  readonly since: number;
  readonly at: number;
}

/** A check-in due on this pass, with when the turn's last one ran, if any. */
export interface CheckInDue {
  readonly turn: RunningTurn;
  readonly previousAt: number | null;
}

/**
 * The check-ins due on this pass: a turn's first once it has run
 * `afterMillis`, then one every `everyMillis` while the same turn keeps
 * running. A new turn starts over, and a turn that ended is forgotten. A
 * turn in `skip` gets none but keeps its record, so it doesn't get one the
 * moment it's no longer skipped.
 */
export const dueCheckIns = (
  records: ReadonlyMap<string, CheckInRecord>,
  turns: ReadonlyArray<RunningTurn>,
  now: number,
  policy: CheckInPolicy,
  skip: ReadonlySet<string> = new Set(),
) => {
  const next = new Map<string, CheckInRecord>();
  const due: Array<CheckInDue> = [];

  for (const turn of turns) {
    const known = records.get(turn.session);
    const same = known?.since === turn.since ? known : undefined;

    if (
      !skip.has(turn.session) &&
      now - turn.since >= policy.afterMillis &&
      (same === undefined || now - same.at >= policy.everyMillis)
    ) {
      due.push({ turn, previousAt: same?.at ?? null });
      next.set(turn.session, { since: turn.since, at: now });
    } else if (same !== undefined) {
      next.set(turn.session, same);
    }
  }

  return { due, records: next };
};

/** A throwaway agent's verdict on a long turn. */
export interface CheckInVerdict {
  readonly stuck: boolean;
  /** One line on how it's going. */
  readonly status: string;
}

/**
 * Read the throwaway agent's answer: a line starting `FINE:` or `STUCK:`, then
 * the status. None when it gave neither.
 */
export const parseVerdict = (said: string | null): CheckInVerdict | null => {
  for (const line of (said ?? "").split("\n")) {
    // Markdown around the verdict, such as **STUCK:**, is allowed
    const found =
      /^[\s>*_`-]*(FINE|STUCK)[*_`\s]*:[*_`\s]*(.*?)[*_`\s]*$/i.exec(line);

    const verdict = found?.[1];
    const status = found?.[2]?.trim() ?? "";

    if (verdict !== undefined && status !== "")
      return {
        stuck: verdict.toUpperCase() === "STUCK",
        status: status.slice(0, 300),
      };
  }

  return null;
};

/**
 * Who a stuck turn wakes: its task's own coordinator, else the newest one, as
 * other worker wakes go; the person when it has no task, or when the only
 * coordinator to wake is the stuck session itself.
 */
export const checkInOwner = (
  turn: RunningTurn,
  coordinators: ReadonlyArray<CoordinatorSession>,
): string | null => {
  if (turn.task === null) return null;

  const owner = wakeTarget(turn.task, coordinators);

  return owner === turn.session ? null : owner;
};

/**
 * What a check-in's verdict leads to: the status kept for the turn, and the
 * coordinator to wake when it looks stuck. A stuck turn with no coordinator
 * to wake needs you instead; a fine one wakes nobody.
 */
export const checkInOutcome = (
  turn: RunningTurn,
  verdict: CheckInVerdict,
  coordinators: ReadonlyArray<CoordinatorSession>,
  now: number,
) => {
  const owner = verdict.stuck ? checkInOwner(turn, coordinators) : null;

  const checkIn: Domain.CheckIn = {
    session: turn.session,
    title: turn.title,
    directory: turn.directory,
    task: turn.task?.id ?? null,
    status: verdict.status,
    stuck: verdict.stuck,
    needsYou: verdict.stuck && owner === null,
    at: now,
  };

  const wake =
    owner === null
      ? null
      : { session: owner, prompt: stuckWakePrompt(turn, verdict.status, now) };

  return { checkIn, wake };
};

/** What the throwaway agent is asked, with the turn's recent messages. */
export const checkInPrompt = (input: {
  readonly turn: RunningTurn;
  readonly now: number;
  readonly previous: { readonly at: number; readonly status: string } | null;
  readonly transcript: string;
}) => {
  const minutes = (millis: number) => Math.round(millis / 60_000);

  return [
    `You're checking on another agent's OpenCode session, "${input.turn.title ?? input.turn.session}", whose current turn has been running for ${minutes(input.now - input.turn.since)} minutes${input.turn.task === null ? "" : `, on the task "${input.turn.task.title}"`}.`,
    input.previous === null
      ? "This is its first check-in."
      : `Its last check-in, ${minutes(input.now - input.previous.at)} minutes ago, said: ${input.previous.status}`,
    "Its newest messages are below, oldest first. Don't use any tools and don't contact anyone: only read them.",
    "Judge whether it's stuck: looping on the same step, a tool that has been running far too long, waiting on something that won't come, or nothing done since the last check-in. Slow but making progress is fine.",
    "Answer with exactly one line, `FINE: <status>` or `STUCK: <status>`, where the status says in under 25 plain words what it's doing now (and, when stuck, why).",
    "",
    "<messages>",
    input.transcript,
    "</messages>",
  ].join("\n");
};

/** Prompt waking a coordinator when a check-in finds one of its workers stuck. */
export const stuckWakePrompt = (
  turn: RunningTurn,
  status: string,
  now: number,
) =>
  [
    "Worker update:",
    `- ${turn.title ?? turn.session} (${turn.session}): looks stuck after ${Math.round((now - turn.since) / 60_000)} minutes working: ${status}${turn.task === null ? "" : ` (task ${turn.task.id}: ${turn.task.title})`}`,
    "Inspect it with `worker_read` or `worker` and help it on or update its task.",
  ].join("\n");

/** One snapshot of OpenCode, hc and open tasks for `evaluate`. */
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
    {
      readonly active: boolean;
      readonly outcome: SessionOutcome | null;
      /** The session that started it, for a subagent's or child's session. */
      readonly parent?: string | null;
    }
  >;
  /**
   * Pane machines that answered on this pass (`null` for this machine). A
   * machine missing here wasn't reachable, so its previous workers are kept.
   */
  readonly reachableMachines: ReadonlySet<string | null>;
  /** Turns running on this machine's OpenCode service that may get a check-in. */
  readonly turns: ReadonlyArray<RunningTurn>;
  /**
   * Other machines whose headless workers were read through their channel.
   * One missing here is unreachable, so its workers keep their last states
   * rather than going.
   */
  readonly reachableWorkerMachines: ReadonlySet<string>;
  /**
   * This machine's OpenCode service: its identity, new on each start even at
   * the same address, and when its process started. None when not known.
   */
  readonly service?: {
    readonly id: string;
    readonly startedAt: number | null;
  } | null;
  /** Open tasks, to find a working one nothing works on any more. */
  readonly tasks?: ReadonlyArray<Domain.Task>;
}

/** Stable key for a headless session. */
export const sessionKey = (session: string) => `session:${session}`;

/** Stable key for a headless session on another machine. */
export const remoteSessionKey = (machine: string, session: string) =>
  `session:${machine}:${session}`;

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

/** The remote machines, reached through hc, that open tasks' pane links name. */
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

/** Match a headless session on another machine to its open task, if linked. */
export const taskForRemoteSession = (
  tasks: ReadonlyArray<Domain.Task>,
  machine: string,
  session: string,
): Domain.Task | null => taskOfLinked(tasks, session, machine);

/**
 * Another machine's headless workers that belong to open tasks here, started
 * there or taken on, as the watcher sees its own. Its other sessions belong
 * to someone else.
 */
export const fromRemote = (
  machine: string,
  observed: ReadonlyArray<{
    readonly session: string;
    readonly title: string | null;
    readonly directory: string | null;
    readonly state: ObservedState;
    readonly outcome: SessionOutcome | null;
    readonly waitingOn: string | null;
  }>,
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<ObservedWorker> =>
  observed.flatMap((each) => {
    const task = taskForRemoteSession(tasks, machine, each.session);

    return task === null
      ? []
      : [
          {
            key: remoteSessionKey(machine, each.session),
            mode: "headless" as const,
            session: each.session,
            pane: null,
            name: null,
            machine,
            title: each.title,
            directory: each.directory,
            state: each.state,
            outcome: each.outcome,
            waitingOn: each.waitingOn,
            task,
          },
        ];
  });

/**
 * The open task a session works on, by its link on `machine`. A session that
 * started workers for a task is that task's first session link
 * (`worker_start` and `swarm_start` link the caller first), so where it's
 * linked to several, the one it's a worker of wins over one it started.
 */
const taskOfLinked = (
  tasks: ReadonlyArray<Domain.Task>,
  session: string,
  machine: string | null,
): Domain.Task | null => {
  const linked = tasks.filter((task) =>
    task.links.some(
      (link) =>
        link.kind === "session" &&
        link.ref === session &&
        link.machine === machine,
    ),
  );

  const started = (task: Domain.Task) =>
    task.links.find((link) => link.kind === "session")?.ref === session;

  return linked.find((task) => !started(task)) ?? linked[0] ?? null;
};

/** Match a headless session to its open task, if linked. */
export const taskForSession = (
  tasks: ReadonlyArray<Domain.Task>,
  session: string,
): Domain.Task | null => taskOfLinked(tasks, session, null);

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

/**
 * One coordinator's share of a pass's worker updates, failed nudges and
 * working tasks nothing works on.
 */
export interface CoordinatorWake {
  readonly session: string;
  readonly updates: ReadonlyArray<CoordinatorUpdate>;
  readonly failedNudges: ReadonlyArray<FailedNudge>;
  readonly stranded: ReadonlyArray<Domain.Task>;
}

/**
 * Group a pass's worker updates, failed worker nudges and stranded tasks by
 * the coordinator each goes to, so each coordinator is woken once with only
 * its own.
 */
export const routeWorkerWakes = (
  coordinators: ReadonlyArray<CoordinatorSession>,
  updates: ReadonlyArray<CoordinatorUpdate>,
  failedNudges: ReadonlyArray<FailedNudge>,
  stranded: ReadonlyArray<Domain.Task> = [],
): ReadonlyArray<CoordinatorWake> => {
  const bySession = new Map<
    string,
    {
      updates: Array<CoordinatorUpdate>;
      failedNudges: Array<FailedNudge>;
      stranded: Array<Domain.Task>;
    }
  >();

  const share = (session: string) => {
    const known = bySession.get(session);

    if (known !== undefined) return known;

    const fresh = { updates: [], failedNudges: [], stranded: [] };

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

  for (const task of stranded) {
    const session = wakeTarget(task, coordinators);

    if (session !== null) share(session).stranded.push(task);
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
  /**
   * The finished run whose agent asked in the thread, when it's a reply to
   * one: its session has ended, so the reply goes to a coordinator instead.
   */
  readonly run?: EndedRun;
}

/** A finished run left for you, and its agent's ended session. */
export interface EndedRun {
  readonly run: string;
  readonly session: string;
  readonly directory: string;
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
  "OpenCode restarted while you were working, which also stopped any background runs you had going. Check where you left off, rerun what's still needed, and carry on.";

/**
 * Check-in sent to every idle worker on a machine whose OpenCode service
 * restarted: its background shells were the service's children, so they died
 * with it and will never wake it.
 */
export const restartIdlePrompt =
  "OpenCode restarted, which stopped every background run you had going, such as Tear runs, builds, watches and flock waits. They won't finish or wake you. Check which of yours were stopped, rerun the ones still needed, and carry on.";

/**
 * Check-in sent after interrupting a worker's dead turn: one begun before its
 * OpenCode service restarted, or showing working with nothing changing and
 * nothing running for `staleWorkingMillis`.
 */
export const staleWorkingPrompt =
  "Your last turn had stopped (OpenCode restarted or it hung), so it was interrupted. Any background runs it had going may have stopped too. Check where you left off, rerun what's still needed, and carry on.";

/** Nudge prompt sent to the coordinator cut off by an OpenCode restart. */
export const restartCoordinatorPrompt =
  "OpenCode restarted while you were working. Check your open tasks, their Inbox threads and their workers, and carry on.";

/** Prompt waking the coordinator when workers changed state. */
export const coordinatorWakePrompt = (
  updates: ReadonlyArray<CoordinatorUpdate>,
  failedNudges: ReadonlyArray<FailedNudge>,
  stranded: ReadonlyArray<Domain.Task> = [],
): string => {
  const lines: Array<string> = ["Worker update:"];

  for (const update of updates) {
    const label = workerLabel(update.worker);

    const taskPart =
      update.worker.task === null
        ? ""
        : ` (task ${update.worker.task.id}: ${update.worker.task.title})`;

    const waitPart =
      update.to === "blocked" && update.worker.waitingOn !== null
        ? `, ${update.worker.waitingOn}`
        : "";

    lines.push(`- ${label}: ${update.to}${waitPart}${taskPart}`);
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

  for (const task of stranded)
    lines.push(
      `- task ${task.id}: ${task.title} shows working, but none of its workers is live: start what's left, or update or end the task`,
    );

  lines.push(
    "Inspect each changed worker with `worker_read` or `worker` and update its task.",
  );

  return lines.join("\n");
};

/**
 * Prompt waking the coordinator when the person replied in the Inbox: in its
 * own threads, or in one a finished run's agent asked in, whose session has
 * ended, so the coordinator acts on the answer with Upkeep rather than
 * waking that session.
 */
export const coordinatorReplyPrompt = (
  threads: ReadonlyArray<{
    readonly threadId: string;
    readonly subject: string | null;
    readonly run?: EndedRun;
  }>,
): string => {
  const named = (thread: (typeof threads)[number]) =>
    thread.subject ? `${thread.threadId} (${thread.subject})` : thread.threadId;

  const own = threads.filter((thread) => thread.run === undefined);

  const ended = threads.flatMap((thread) =>
    thread.run === undefined ? [] : [{ ...thread, run: thread.run }],
  );

  return [
    ...(own.length === 0
      ? []
      : [
          `The person replied in the Plannotator Inbox: ${own.map(named).join(", ")}. Read the unread thread${own.length === 1 ? "" : "s"} with \`read_thread\` and carry on.`,
        ]),
    ...ended.map(
      (thread) =>
        `The person replied in the Plannotator Inbox thread ${named(thread)}, where Upkeep run ${thread.run.run}'s agent asked them something. That run has finished and its session ${thread.run.session} (in ${thread.run.directory}) has ended, so it's yours to act on: read the thread with \`read_thread\`, do what they decided with Upkeep, such as queueing the job it calls for with its \`run\` operation (a \`change\` job for a fix) or starting a worker of your own, and reply in the thread with what you started. Don't wake that session. Once nothing waits on them, dismiss run ${thread.run.run} with Upkeep's \`dismiss\` operation.`,
    ),
  ].join("\n\n");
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
  state === "blocked" ||
  state === "done" ||
  state === "failed" ||
  state === "gone";

export interface EvaluationResult {
  readonly memory: WatcherMemory;
  readonly persisted: PersistedState;
  readonly nudges: ReadonlyArray<NudgeAction>;
  readonly failedNudges: ReadonlyArray<FailedNudge>;
  readonly coordinatorUpdates: ReadonlyArray<CoordinatorUpdate>;
  readonly handovers: ReadonlyArray<Handover>;
  readonly checkIns: ReadonlyArray<CheckInDue>;
  /**
   * Working tasks flagged on this pass, for their coordinator here only: their
   * workers are all archived, gone or finished and their coordinator isn't
   * handling them (`coordinatorHandling`), for `idlePatienceMillis`.
   */
  readonly strandedTasks: ReadonlyArray<Domain.Task>;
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
 * here: the newest session linked to the task that isn't a worker. A session
 * linked on another machine is always a worker, started or taken on there,
 * even before this watcher has read it: a coordinator links itself with no
 * machine.
 */
const otherOwner = (
  worker: ObservedWorker,
  workerSessions: ReadonlySet<string>,
): string | null =>
  worker.task?.links
    .filter(
      (link) =>
        link.kind === "session" &&
        link.machine === null &&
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
 * and every nudge, failed-nudge notice, coordinator wake and check-in to
 * perform.
 */
export const evaluate = (
  memory: WatcherMemory,
  persisted: PersistedState,
  snapshot: Snapshot,
  now: number,
  policy: CheckInPolicy = defaultCheckInPolicy,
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

  // A restart can keep the same address, so the service's identity counts too
  const serviceId = snapshot.service?.id ?? null;
  const knownServiceId = persisted.serviceId ?? null;

  const restarted =
    snapshot.openCodeUp &&
    (memory.serviceWasDown ||
      (persisted.serviceUrl !== null &&
        snapshot.serviceUrl !== null &&
        persisted.serviceUrl !== snapshot.serviceUrl) ||
      (knownServiceId !== null &&
        serviceId !== null &&
        knownServiceId !== serviceId));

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

    // A dead turn showed working all along: only a change to its session
    // since the nudge says it took the check-in
    const updated = workersByKey.get(key)?.activity?.updated ?? null;

    const tookIt =
      (currentState === "working" ||
        currentState === "done" ||
        currentState === "blocked") &&
      (pending.interrupted !== true ||
        (updated !== null && updated > pending.nudgedAt));

    if (tookIt) {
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
          Match.orElse(() =>
            pending.interrupted === true
              ? "nothing changed after interrupting its dead turn and nudging"
              : "still idle after nudging",
          ),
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

  // 2b. Check in on this machine's headless workers the service left behind.
  // On a restart, every idle one: its background runs were the service's
  // children, so they died with it and will never wake it. At any pass, a dead
  // turn, one begun before the service started, or showing working with no
  // change and nothing running for `staleWorkingMillis`: it's interrupted
  // first, as a prompt would only queue behind it
  const deadTurns = new Set<string>();

  if (snapshot.openCodeUp) {
    const startedAt = snapshot.service?.startedAt ?? null;

    for (const worker of snapshot.workers) {
      if (
        worker.mode !== "headless" ||
        worker.machine !== null ||
        worker.session === null
      )
        continue;

      const activity = worker.activity;

      const deadTurn =
        worker.state === "working" &&
        activity !== undefined &&
        ((startedAt !== null &&
          activity.since !== null &&
          activity.since < startedAt) ||
          (activity.updated !== null &&
            now - activity.updated >= staleWorkingMillis &&
            activity.running === false));

      if (deadTurn) deadTurns.add(worker.key);

      // As with idle nudges, a worker whose task waits on you is left waiting
      const idleAfterRestart =
        restarted &&
        worker.state === "idle" &&
        worker.task?.state !== "needs-you";

      if (
        (!deadTurn && !idleAfterRestart) ||
        nudgesByKey.has(worker.key) ||
        nextPending.has(worker.key) ||
        // A dead turn whose check-in didn't take is told once, not every pass
        (deadTurn && nextFailed.has(worker.key))
      )
        continue;

      const target: NudgeTarget = { mode: "headless", session: worker.session };
      const label = workerLabel(worker);

      nudgesByKey.set(worker.key, {
        key: worker.key,
        target,
        role: "worker",
        label,
        session: worker.session,
        directory: worker.directory,
        task: worker.task,
        prompt: deadTurn ? staleWorkingPrompt : restartIdlePrompt,
        ...(deadTurn && { interrupt: true }),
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
        ...(deadTurn && { interrupted: true }),
      });
      nextFailed.delete(worker.key);
      nextIdleSince.delete(worker.key);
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

      // A dead turn shows working too: its check-in is judged by step 1, and
      // its failure stands until the turn moves again
      if (
        !deadTurns.has(worker.key) &&
        nextPending.get(worker.key)?.interrupted !== true
      ) {
        nextFailed.delete(worker.key);
        nextPending.delete(worker.key);
      }
    } else if (worker.state === "idle") {
      const taskWorking = worker.task?.state === "working";
      const taskWaitingOnPerson = worker.task?.state === "needs-you";

      const interruptedHeadless =
        worker.mode === "headless" &&
        (worker.outcome === "interrupted" || worker.outcome === null);

      const wentIdleFromWorking = prev?.state === "working";

      // Another machine's watcher nudges its own headless workers in place
      const nudgedThere = worker.mode === "headless" && worker.machine !== null;

      const shouldNudge =
        !nudgedThere &&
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
      prev.mode === "pane"
        ? snapshot.reachableMachines.has(prev.machine)
        : prev.machine === null
          ? snapshot.openCodeUp
          : snapshot.reachableWorkerMachines.has(prev.machine);

    if (!reachable) {
      // Keep last known state while its host/service isn't reachable
      nextLastWorkers.set(key, prev);

      continue;
    }

    nextIdleSince.delete(key);

    // Archived or deleted: its coordinator hears, even after it finished
    if (memory.seeded && prev.state !== "gone") {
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
      // Only this machine's sessions stop when its OpenCode restarts
      if (
        worker.mode === "headless" &&
        worker.machine === null &&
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

  // 6. Check in on long turns, but not a worker already reported blocked,
  // whose coordinator was woken for it; kept as they were while OpenCode is down
  const blocked = new Set(
    snapshot.workers.flatMap((worker) =>
      worker.state === "blocked" && worker.session !== null
        ? [worker.session]
        : [],
    ),
  );

  const checkIns = snapshot.openCodeUp
    ? dueCheckIns(memory.checkIns, snapshot.turns, now, policy, blocked)
    : { due: [], records: memory.checkIns };

  // 7. A working task nothing works on: every worker linked to it archived,
  // gone or finished, and its coordinator not handling it. Only the machine
  // its coordinator runs on judges it, as only that one sees its sessions.
  // Flagged once it has stayed so for `idlePatienceMillis`, once a stranding;
  // kept as it was while a machine one of its workers is on doesn't answer
  const stranded = new Map<string, StrandedRecord>();
  const strandedTasks: Array<Domain.Task> = [];

  if (snapshot.openCodeUp) {
    const coordinatorSessions = new Set(
      snapshot.coordinators.map((one) => one.session),
    );

    // Every session with a busy one at or below it: a worker counts as live
    // while any child or subagent session it started works
    const busyUnder = new Set<string>();

    for (const [id, info] of snapshot.openCodeSessions) {
      if (!info.active) continue;

      for (
        let at: string | null | undefined = id;
        at !== null && at !== undefined && !busyUnder.has(at);
        at = snapshot.openCodeSessions.get(at)?.parent
      )
        busyUnder.add(at);
    }

    // Live is anything but finished, failed, archived or gone: blocked on a
    // question or a permission prompt, or idle mid-task, counts
    const liveWorker = (worker: ObservedWorker) =>
      worker.state === "working" ||
      worker.state === "blocked" ||
      worker.state === "idle";

    for (const task of snapshot.tasks ?? []) {
      if (task.state !== "working") continue;

      const owner = taskCoordinator(task, snapshot.coordinators);

      if (owner === null) continue;

      const ownerSession = coordinatorsByKey.get(sessionKey(owner));

      if (ownerSession !== undefined && coordinatorHandling(ownerSession, now))
        continue;

      const workerLinks = task.links.filter(
        (link) =>
          link.kind === "pane" ||
          (link.kind === "session" && !coordinatorSessions.has(link.ref)),
      );

      if (workerLinks.length === 0) continue;

      const known = memory.stranded.get(task.id);

      const unreachable = workerLinks.some(
        (link) =>
          link.machine !== null &&
          !(link.kind === "pane"
            ? snapshot.reachableMachines.has(link.machine)
            : snapshot.reachableWorkerMachines.has(link.machine)),
      );

      if (unreachable) {
        if (known !== undefined) stranded.set(task.id, known);

        continue;
      }

      const anyLive =
        snapshot.workers.some(
          (worker) =>
            liveWorker(worker) &&
            (worker.task?.id === task.id ||
              workerLinks.some(
                (link) =>
                  link.kind === "session" &&
                  link.ref === worker.session &&
                  link.machine === worker.machine,
              )),
        ) ||
        workerLinks.some(
          (link) =>
            link.kind === "session" &&
            link.machine === null &&
            (busyUnder.has(link.ref) ||
              // A session it took on rather than started, still open here
              (!workerSessions.has(link.ref) &&
                snapshot.openCodeSessions.has(link.ref))),
        );

      if (anyLive) continue;

      const since = known?.since ?? now;
      const due = known?.flagged !== true && now - since >= idlePatienceMillis;

      if (due) strandedTasks.push(task);

      stranded.set(task.id, { since, flagged: known?.flagged === true || due });
    }
  }

  return {
    memory: {
      seeded: true,
      lastWorkers: nextLastWorkers,
      idleSince: nextIdleSince,
      pendingNudges: nextPending,
      nudgeFailed: nextFailed,
      serviceWasDown: !snapshot.openCodeUp,
      checkIns: checkIns.records,
      stranded: snapshot.openCodeUp ? stranded : memory.stranded,
    },
    persisted: {
      working: nextWorking,
      serviceUrl: snapshot.openCodeUp
        ? snapshot.serviceUrl
        : persisted.serviceUrl,
      serviceId: snapshot.openCodeUp
        ? (serviceId ?? knownServiceId)
        : knownServiceId,
      handledReplies: persisted.handledReplies,
    },
    nudges: [...nudgesByKey.values()],
    failedNudges,
    coordinatorUpdates,
    handovers,
    checkIns: checkIns.due,
    strandedTasks,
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

  const { id, pid } = registration.value;

  // The process's start, from its /proc entry, where Linux has one
  const startedAt =
    pid === undefined
      ? null
      : yield* fs.stat(`/proc/${pid}`).pipe(
          Effect.map((info) => Option.getOrNull(info.mtime)?.getTime() ?? null),
          Effect.orElseSucceed(() => null),
        );

  return Option.some({
    url: base,
    client,
    pid: pid ?? null,
    service:
      id === undefined && pid === undefined
        ? null
        : { id: `${id ?? ""}:${pid ?? ""}`, startedAt },
  });
});

/**
 * The folders the shell commands of OpenCode's service (process `pid`) run
 * in: every process under its `opencode-pty` child, which runs the agents'
 * shells, background ones included, read from /proc. The service's other
 * children, such as a Claude agent's process that lives as long as its
 * session, don't count. Empty where there's no /proc to read.
 */
export const busyFolders = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const pids = (yield* fs
      .readDirectory("/proc")
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
      (name) => /^\d+$/.test(name),
    );

    // Each process's name and parent, from /proc/<pid>/stat: `pid (name) state ppid …`
    const processes = yield* Effect.forEach(
      pids,
      (child) =>
        fs.readFileString(`/proc/${child}/stat`).pipe(
          Effect.map((stat) => ({
            pid: Number(child),
            name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
            parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]),
          })),
          Effect.orElseSucceed(() => ({
            pid: Number(child),
            name: "",
            parent: -1,
          })),
        ),
      { concurrency: 16 },
    );

    const children = new Map<number, Array<number>>();

    for (const process of processes)
      children.set(process.parent, [
        ...(children.get(process.parent) ?? []),
        process.pid,
      ]);

    const shells = processes
      .filter(
        (process) => process.parent === pid && process.name === "opencode-pty",
      )
      .map((process) => process.pid);

    const descendants: Array<number> = [];
    const queue = shells.flatMap((shell) => children.get(shell) ?? []);

    while (queue.length > 0) {
      const next = queue.shift();

      if (next === undefined) break;

      descendants.push(next);
      queue.push(...(children.get(next) ?? []));
    }

    return new Set(
      (yield* Effect.forEach(
        descendants,
        (child) => fs.readLink(`/proc/${child}/cwd`).pipe(Effect.option),
        { concurrency: 16 },
      )).flatMap((cwd) => (Option.isSome(cwd) ? [cwd.value] : [])),
    );
  });

/** Whether any of `folders` is `directory` or inside it. */
export const runsIn = (
  folders: ReadonlySet<string>,
  directory: string | null,
): boolean | null =>
  directory === null
    ? null
    : [...folders].some(
        (folder) => folder === directory || folder.startsWith(`${directory}/`),
      );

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

/** Interrupt a session's turn, such as one left dead by an OpenCode restart. */
export const interruptSession = (
  client: HttpClient.HttpClient,
  session: string,
) =>
  client
    .post(`/api/session/${encodeURIComponent(session)}/interrupt`)
    .pipe(Effect.asVoid);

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
      updated: info.time?.updated ?? null,
    }));

/**
 * The sessions watched as workers: every one marked as an Upkeep worker, plus
 * any local session linked to an open task, or in `linked`, the ones a
 * coordinator on another machine follows here. A coordinator is never a
 * worker: `worker_start` links the coordinator that called it to the task
 * too, and would otherwise be reported to itself as a worker of each task it
 * started.
 */
export const workerSessionsOf = (
  sessions: ReadonlyArray<SessionInfo>,
  tasks: ReadonlyArray<Domain.Task>,
  linked: ReadonlyArray<string> = [],
) => {
  const linkedSessionIds = new Set([
    ...linked,
    ...tasks.flatMap((task) =>
      task.links.flatMap((link) =>
        link.kind === "session" && link.machine === null ? [link.ref] : [],
      ),
    ),
  ]);

  return sessions.filter(
    (info) =>
      !isCoordinatorSession(info) &&
      (isMarked(info.metadata) || linkedSessionIds.has(info.id)),
  );
};

/**
 * Read the coordinator sessions, headless workers and active session map from
 * this machine's OpenCode background service, with `linked` sessions read as
 * workers too.
 */
export const readOpenCode = (
  client: HttpClient.HttpClient,
  tasks: ReadonlyArray<Domain.Task>,
  linked: ReadonlyArray<string> = [],
  servicePid: number | null = null,
) =>
  Effect.gen(function* () {
    // Where the service's shell commands run, to tell a dead turn from a long command
    const folders = servicePid === null ? null : yield* busyFolders(servicePid);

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

    const coordinators = coordinatorsOf(listed.data, active).map(
      (coordinator) => ({
        ...coordinator,
        running:
          folders === null ? null : runsIn(folders, coordinator.directory),
      }),
    );

    const workerInfos = workerSessionsOf(listed.data, tasks, linked);

    // Read every waiting permission prompt once, not one session at a time
    const prompts = yield* permissionRequests(client).pipe(
      Effect.orElseSucceed((): ReadonlyArray<PermissionRequest> => []),
    );

    const questions = (session: string) =>
      getJson(Forms, `/api/session/${encodeURIComponent(session)}/form`).pipe(
        Effect.map(({ data }) => data.length),
        Effect.orElseSucceed(() => 0),
      );

    const workers: ReadonlyArray<ObservedWorker> = yield* Effect.forEach(
      workerInfos,
      (info) =>
        Effect.gen(function* () {
          const archived = info.time?.archived !== undefined;

          const waitingOn = archived
            ? null
            : blockedOn(
                yield* questions(info.id),
                prompts.filter((prompt) => prompt.sessionID === info.id),
              );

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
              waiting: waitingOn !== null,
              outcome,
            }),
            outcome,
            waitingOn,
            task: taskForSession(tasks, info.id),
            activity: {
              since: info.time?.busy ?? null,
              updated: info.time?.updated ?? null,
              running:
                folders === null
                  ? null
                  : runsIn(folders, info.location?.directory ?? null),
            },
          };
        }),
      { concurrency: 4 },
    );

    const openCodeSessions = new Map(
      listed.data.map(
        (info) =>
          [
            info.id,
            {
              active: active.has(info.id),
              outcome: info.outcome ?? null,
              parent: info.parentID ?? null,
            },
          ] as const,
      ),
    );

    return {
      coordinators,
      workers,
      active,
      openCodeSessions,
      turns: runningTurnsOf(listed.data, active, tasks),
    };
  });

/**
 * The turns running on this machine's OpenCode service that may get a
 * check-in: every top-level session working now, but never a throwaway
 * check-in session. A subagent's session is left to the session that started
 * it. A coordinator's turn has no task: it's linked to every task it started.
 */
export const runningTurnsOf = (
  sessions: ReadonlyArray<SessionInfo>,
  active: ReadonlySet<string>,
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<RunningTurn> =>
  sessions.flatMap((info) => {
    const since = info.time?.busy;

    if (
      since === undefined ||
      !active.has(info.id) ||
      info.time?.archived !== undefined ||
      (info.parentID !== undefined && info.parentID !== null) ||
      Domain.isCheckInSession(info.metadata)
    )
      return [];

    return [
      {
        session: info.id,
        title: info.title ?? null,
        directory: info.location?.directory ?? null,
        since,
        task: isCoordinatorSession(info)
          ? null
          : taskForSession(tasks, info.id),
      },
    ];
  });

/**
 * This machine's headless workers as its watcher reads them, with `linked`,
 * sessions here that a coordinator's open tasks link to, such as ones it took
 * on, for that coordinator's watcher on another machine, which asks through
 * the server.
 */
export const observeHere = Effect.fn("Watch.observeHere")(
  function* (linked: ReadonlyArray<string>) {
    const service = yield* openCodeService;

    if (Option.isNone(service))
      return yield* new WorkerFailed({
        message: "OpenCode's service isn't running on this machine",
      });

    const { workers } = yield* readOpenCode(service.value.client, [], linked);

    return workers.flatMap((worker) =>
      worker.session === null
        ? []
        : [
            {
              session: worker.session,
              title: worker.title,
              directory: worker.directory,
              state: worker.state,
              outcome: worker.outcome,
              waitingOn: worker.waitingOn,
            },
          ],
    );
  },
  Effect.mapError((error) =>
    error instanceof WorkerFailed
      ? error
      : new WorkerFailed({
          message: `Couldn't read this machine's workers: ${String(error)}`,
        }),
  ),
);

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
  waitingOn: null,
  task: taskForPane(tasks, worker),
});
