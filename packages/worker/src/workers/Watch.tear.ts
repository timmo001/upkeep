/**
 * A Tear model of the worker watcher's pure pass evaluation (`Watch.evaluate`):
 * idle patience, in-place nudges, OpenCode outages and restarts, nudge
 * verification timeouts, coordinator wake updates, permission prompts and
 * check-ins on long turns. Checks that nudges never fire while OpenCode is
 * down, never double-fire for a pending or failed worker, never nudge a
 * worker whose task is waiting on the person, and keep in-flight headless
 * nudges persisted across restarts. Two coordinator sessions stay open, both
 * linked to the worker's task, and take turns as the newest: neither is ever
 * watched as a worker or reported as one.
 *
 * A pending permission prompt makes the worker blocked, and its owner's wake
 * says what the prompt asks. Check-ins fire on each running turn once it has
 * run the threshold, and again only after each interval; never on a throwaway
 * check-in session or a worker already reported blocked. With the throwaway
 * agent's verdict stubbed, a stuck turn wakes its task's coordinator, or
 * needs you when it has no task, and a fine one wakes nobody.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import {
  blockedOn,
  checkInOutcome,
  coordinatorsOf,
  coordinatorWakePrompt,
  emptyMemory,
  emptyPersisted,
  evaluate,
  idlePatienceMillis,
  nudgeVerifyMillis,
  restartIdlePrompt,
  routeWorkerWakes,
  runningTurnsOf,
  sessionKey,
  wakeTarget,
  workerSessionsOf,
  type CheckInDue,
  type CheckInPolicy,
  type CoordinatorUpdate,
  type FailedNudge,
  type NudgeAction,
  type ObservedState,
  type ObservedWorker,
  type PersistedState,
  type RunningTurn,
  type SessionInfo,
  type SessionOutcome,
  type Snapshot,
  type WatcherMemory,
} from "./Watch";

type TaskMode = "working" | "needs-you" | "none";

type CoordWhich = "newest" | "other";

type Checked = "worker" | "free";

type WorkerOp =
  | { op: "setWorker"; state: ObservedState; outcome: SessionOutcome | null }
  | { op: "setTask"; mode: TaskMode }
  | {
      op: "setCoordinator";
      which: CoordWhich;
      working: boolean;
      outcome: SessionOutcome | null;
    }
  | { op: "touchOtherCoordinator" }
  | { op: "setPermission"; waiting: boolean }
  | { op: "setWorktreeGone"; gone: boolean }
  | { op: "setFree"; running: boolean }
  | { op: "setVerdict"; who: Checked; stuck: boolean }
  | { op: "serviceDown" }
  | { op: "serviceUp"; newUrl: boolean }
  | { op: "advance"; ms: number }
  | { op: "pass" };

interface PassReply {
  readonly nudges: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly wakes: ReadonlyArray<{
    readonly key: string;
    readonly to: ObservedState;
  }>;
}

interface CoordState {
  working: boolean;
  outcome: SessionOutcome | null;
  updated: number;
  since: number;
}

/** A check-in this pass, with what its stubbed verdict led to. */
interface CheckInSeen {
  readonly session: string;
  readonly since: number;
  readonly stuck: boolean;
  readonly task: string | null;
  readonly wake: string | null;
  readonly needsYou: boolean;
  /** Who a stuck turn should wake: its task's coordinator, or none for you. */
  readonly expectedOwner: string | null;
}

interface App {
  memory: WatcherMemory;
  persisted: PersistedState;
  now: number;
  openCodeUp: boolean;
  serviceUrl: string;
  urlCounter: number;
  workerState: ObservedState;
  workerOutcome: SessionOutcome | null;
  workerSince: number;
  permission: boolean;
  /** The worker's worktree was removed, so OpenCode can't read its questions or prompts. */
  worktreeGone: boolean;
  freeRunning: boolean;
  freeSince: number;
  verdicts: Map<Checked, boolean>;
  taskMode: TaskMode;
  coords: Map<string, CoordState>;
  clock: number;
  lastSnapshot: Snapshot | null;
  lastNudges: ReadonlyArray<NudgeAction>;
  lastFailed: ReadonlyArray<FailedNudge>;
  lastWakes: ReadonlyArray<CoordinatorUpdate>;
  lastWakePrompts: ReadonlyArray<{
    readonly session: string;
    readonly prompt: string;
  }>;
  lastPersistedBeforeDown: ReadonlyArray<string>;
  lastCheckIns: ReadonlyArray<CheckInSeen>;
  /** OpenCode came back on this step, so the pass sees a restart. */
  cameBack: boolean;
}

interface Snap {
  readonly cameBack: boolean;
  readonly lastNudgePrompts: ReadonlyArray<{
    readonly key: string;
    readonly prompt: string;
  }>;
  readonly now: number;
  readonly openCodeUp: boolean;
  readonly workerState: ObservedState;
  readonly workerOutcome: SessionOutcome | null;
  readonly observedWorkerState: ObservedState | null;
  readonly permission: boolean;
  readonly worktreeGone: boolean;
  readonly taskMode: TaskMode;
  readonly pendingKeys: ReadonlyArray<string>;
  readonly failedKeys: ReadonlyArray<string>;
  readonly persistedWorking: ReadonlyArray<string>;
  readonly lastNudges: ReadonlyArray<string>;
  readonly lastFailed: ReadonlyArray<string>;
  readonly lastWakes: ReadonlyArray<{
    readonly key: string;
    readonly to: ObservedState;
  }>;
  readonly lastWakePrompts: ReadonlyArray<{
    readonly session: string;
    readonly prompt: string;
  }>;
  readonly lastPersistedBeforeDown: ReadonlyArray<string>;
  readonly coordinator: string | null;
  readonly watchedSessions: ReadonlyArray<string | null>;
  readonly wakeSessions: ReadonlyArray<string | null>;
  /** The turns the pass could check in on, before the watcher's own filtering. */
  readonly turns: ReadonlyArray<{
    readonly session: string;
    readonly since: number;
  }>;
  readonly lastCheckIns: ReadonlyArray<CheckInSeen>;
}

interface State {
  readonly prevPending: ReadonlyArray<string>;
  readonly prevFailed: ReadonlyArray<string>;
  readonly prevWorkerWakeState: ObservedState | null;
  /** The model's own record of each turn's last check-in, by session. */
  readonly checkIns: Readonly<
    Record<string, { readonly since: number; readonly at: number }>
  >;
}

const workerSession = "ses_worker_1";
const freeSession = "ses_free_1";
const throwawaySession = "ses_checkin_1";
const coordSessions = ["ses_coord_1", "ses_coord_2"] as const;
const workerKey = sessionKey(workerSession);

/** Short check-in times so a run reaches them in a few steps. */
const policy: CheckInPolicy = { afterMillis: 60_000, everyMillis: 45_000 };

/** The permission prompt the worker waits on while `permission` is set. */
const prompt = {
  id: "per_1",
  sessionID: workerSession,
  action: "bash",
  resources: ["git push origin main"],
};

// worker_start links the calling coordinator to the task too, and either may have started it
const taskFor = (mode: TaskMode): Domain.Task | null =>
  mode === "none"
    ? null
    : {
        id: "01TASKWATCH",
        title: "Fix watcher",
        state: mode,
        summary: null,
        links: [
          { kind: "session", ref: workerSession, machine: null, at: 1 },
          ...coordSessions.map((ref) => ({
            kind: "session" as const,
            ref,
            machine: null,
            at: 1,
          })),
        ],
        createdAt: 1,
        updatedAt: 1,
        endedAt: null,
      };

const newestCoord = (app: App) =>
  [...app.coords.entries()].toSorted((a, b) => b[1].updated - a[1].updated)[0];

/**
 * What `readOpenCode` makes of the worker's questions and prompts: with its
 * worktree removed, both reads fail and count as nothing waiting.
 */
const waitingOnOf = (app: App): string | null =>
  app.worktreeGone
    ? blockedOn(0, [])
    : app.permission
      ? blockedOn(0, [prompt])
      : app.workerState === "blocked"
        ? blockedOn(1, [])
        : null;

/** The worker's observed state, as `headlessStateOf` makes it from what it waits on. */
const workerStateOf = (app: App): ObservedState => {
  if (app.workerState === "gone") return "gone";

  if (waitingOnOf(app) !== null) return "blocked";

  return app.workerState === "blocked" ? "idle" : app.workerState;
};

/** Every session on the service, as `GET /api/session` lists them. */
const sessionsOf = (app: App): ReadonlyArray<SessionInfo> => {
  const sessions: Array<SessionInfo> = [...app.coords.entries()].map(
    ([id, coord]) => ({
      id,
      parentID: null,
      agent: "coordinator",
      title: `Coordinator ${id}`,
      outcome: coord.outcome,
      location: { directory: "/home" },
      time: { updated: coord.updated, busy: coord.since },
    }),
  );

  if (app.workerState !== "gone") {
    sessions.push({
      id: workerSession,
      parentID: null,
      agent: "build",
      title: "Worker 1",
      outcome: app.workerOutcome,
      location: { directory: "/repo" },
      time: { updated: 1, busy: app.workerSince },
    });
  }

  sessions.push(
    {
      id: freeSession,
      parentID: null,
      agent: "build",
      title: "Someone's own session",
      outcome: null,
      location: { directory: "/elsewhere" },
      time: { updated: 1, busy: app.freeSince },
    },
    // A check-in's throwaway session, running from long before the model starts
    {
      id: throwawaySession,
      parentID: null,
      agent: "plan",
      title: "Check-in: Worker 1",
      outcome: null,
      location: { directory: "/repo" },
      time: { updated: 1, busy: 0 },
      metadata: Domain.checkInMetadata,
    },
  );

  return sessions;
};

/** The sessions whose agent is running now, as `GET /api/session/active` has them. */
const activeOf = (app: App) =>
  new Set<string>([
    ...[...app.coords].flatMap(([id, coord]) => (coord.working ? [id] : [])),
    // A turn waiting on a permission prompt is still running
    ...(app.workerState === "working" ? [workerSession] : []),
    ...(app.freeRunning ? [freeSession] : []),
    throwawaySession,
  ]);

/** Build the pass's snapshot from OpenCode's session list the way `readOpenCode` does. */
const buildSnapshot = (app: App): Snapshot => {
  if (!app.openCodeUp) {
    return {
      openCodeUp: false,
      serviceUrl: null,
      coordinators: [],
      workers: [],
      openCodeSessions: new Map(),
      reachableMachines: new Set([null]),
      turns: [],
      reachableWorkerMachines: new Set(),
    };
  }

  const sessions = sessionsOf(app);
  const active = activeOf(app);
  const tasks = [taskFor(app.taskMode)].filter((task) => task !== null);

  const workers: ReadonlyArray<ObservedWorker> = workerSessionsOf(
    sessions,
    tasks,
  ).map((info) => ({
    key: sessionKey(info.id),
    mode: "headless",
    session: info.id,
    pane: null,
    name: null,
    machine: null,
    title: info.title ?? null,
    directory: info.location?.directory ?? null,
    state: workerStateOf(app),
    outcome: info.outcome ?? null,
    waitingOn: waitingOnOf(app),
    task:
      tasks.find((task) => task.links.some((link) => link.ref === info.id)) ??
      null,
  }));

  return {
    openCodeUp: true,
    serviceUrl: app.serviceUrl,
    coordinators: coordinatorsOf(sessions, active),
    workers,
    openCodeSessions: new Map(
      sessions.map((info) => [
        info.id,
        { active: active.has(info.id), outcome: info.outcome ?? null },
      ]),
    ),
    reachableMachines: new Set([null]),
    turns: runningTurnsOf(sessions, active, tasks),
    reachableWorkerMachines: new Set(),
  };
};

/** Apply the stubbed verdict to a due check-in, as `InboxReplies` does. */
const seeCheckIn = (
  app: App,
  snapshot: Snapshot,
  due: CheckInDue,
): CheckInSeen => {
  const who: Checked = due.turn.session === freeSession ? "free" : "worker";
  const stuck = app.verdicts.get(who) ?? false;

  const outcome = checkInOutcome(
    due.turn,
    { stuck, status: stuck ? "Looping on the same test" : "Running tests" },
    snapshot.coordinators,
    app.now,
  );

  const target = wakeTarget(due.turn.task, snapshot.coordinators);

  return {
    session: due.turn.session,
    since: due.turn.since,
    stuck,
    task: outcome.checkIn.task,
    wake: outcome.wake?.session ?? null,
    needsYou: outcome.checkIn.needsYou,
    expectedOwner:
      due.turn.task === null || target === due.turn.session ? null : target,
  };
};

const runPass = (app: App): PassReply => {
  const beforeDown = app.persisted.working.map((item) => item.session);

  const snapshot = buildSnapshot(app);

  app.lastSnapshot = snapshot;

  const result = evaluate(app.memory, app.persisted, snapshot, app.now, policy);

  app.memory = result.memory;
  app.persisted = result.persisted;
  app.lastNudges = result.nudges;
  app.lastFailed = result.failedNudges;
  app.lastWakes = result.coordinatorUpdates;

  app.lastWakePrompts = routeWorkerWakes(
    snapshot.coordinators,
    result.coordinatorUpdates,
    result.failedNudges.filter((failed) => failed.role === "worker"),
  ).map((wake) => ({
    session: wake.session,
    prompt: coordinatorWakePrompt(wake.updates, wake.failedNudges),
  }));

  app.lastCheckIns = result.checkIns.map((due) =>
    seeCheckIn(app, snapshot, due),
  );

  if (!app.openCodeUp) {
    app.lastPersistedBeforeDown = beforeDown;
  }

  return {
    nudges: result.nudges.map((item) => item.key),
    failed: result.failedNudges.map((item) => item.key),
    wakes: result.coordinatorUpdates.map((item) => ({
      key: item.worker.key,
      to: item.to,
    })),
  };
};

const watcher = host<App, WorkerOp, PassReply, Snap>({
  open: () => ({
    memory: emptyMemory,
    persisted: emptyPersisted,
    now: 100_000,
    openCodeUp: true,
    serviceUrl: "http://127.0.0.1:4100",
    urlCounter: 0,
    workerState: "working",
    workerOutcome: null,
    workerSince: 100_000,
    permission: false,
    worktreeGone: false,
    freeRunning: false,
    freeSince: 100_000,
    verdicts: new Map(),
    taskMode: "working",
    coords: new Map(
      coordSessions.map((id, index) => [
        id,
        {
          working: false,
          outcome: "succeeded",
          updated: index + 1,
          since: 100_000,
        },
      ]),
    ),
    clock: coordSessions.length,
    lastSnapshot: null,
    lastNudges: [],
    lastFailed: [],
    lastWakes: [],
    lastWakePrompts: [],
    lastPersistedBeforeDown: [],
    lastCheckIns: [],
    cameBack: false,
  }),
  act: (app, a) => {
    app.cameBack = a.op === "serviceUp" && !app.openCodeUp;

    switch (a.op) {
      case "setWorker":
        // A turn that starts again starts a new check-in schedule
        if (a.state === "working" && app.workerState !== "working")
          app.workerSince = app.now;

        app.workerState = a.state;
        app.workerOutcome = a.outcome;

        return runPass(app);

      case "setTask":
        app.taskMode = a.mode;

        return runPass(app);

      case "setCoordinator": {
        const newest = newestCoord(app)?.[0];

        for (const [id, coord] of app.coords) {
          if ((id === newest) === (a.which === "newest")) {
            if (a.working && !coord.working) coord.since = app.now;

            coord.working = a.working;
            coord.outcome = a.outcome;
          }
        }

        return runPass(app);
      }

      case "touchOtherCoordinator": {
        // The person uses the other coordinator, so it becomes the newest
        const newest = newestCoord(app)?.[0];

        app.clock += 1;

        for (const [id, coord] of app.coords) {
          if (id !== newest) coord.updated = app.clock;
        }

        return runPass(app);
      }

      case "setPermission":
        app.permission = a.waiting;

        return runPass(app);

      case "setWorktreeGone":
        app.worktreeGone = a.gone;

        return runPass(app);

      case "setFree":
        if (a.running && !app.freeRunning) app.freeSince = app.now;

        app.freeRunning = a.running;

        return runPass(app);

      case "setVerdict":
        app.verdicts.set(a.who, a.stuck);

        return runPass(app);

      case "serviceDown":
        app.openCodeUp = false;

        return runPass(app);

      case "serviceUp":
        app.openCodeUp = true;

        if (a.newUrl) {
          app.urlCounter += 1;
          app.serviceUrl = `http://127.0.0.1:${4100 + app.urlCounter}`;
        }

        return runPass(app);

      case "advance":
        app.now += a.ms;

        return runPass(app);

      case "pass":
        return runPass(app);
    }
  },
  observe: (app) => ({
    cameBack: app.cameBack,
    lastNudgePrompts: app.lastNudges.map((item) => ({
      key: item.key,
      prompt: item.prompt,
    })),
    now: app.now,
    openCodeUp: app.openCodeUp,
    workerState: app.workerState,
    workerOutcome: app.workerOutcome,
    observedWorkerState:
      app.lastSnapshot?.workers.find((item) => item.key === workerKey)?.state ??
      null,
    permission: app.permission,
    worktreeGone: app.worktreeGone,
    taskMode: app.taskMode,
    pendingKeys: [...app.memory.pendingNudges.keys()],
    failedKeys: [...app.memory.nudgeFailed],
    persistedWorking: app.persisted.working.map((item) => item.session),
    lastNudges: app.lastNudges.map((item) => item.key),
    lastFailed: app.lastFailed.map((item) => item.key),
    lastWakes: app.lastWakes.map((item) => ({
      key: item.worker.key,
      to: item.to,
    })),
    lastWakePrompts: app.lastWakePrompts,
    lastPersistedBeforeDown: app.lastPersistedBeforeDown,
    coordinator: app.lastSnapshot?.coordinators[0]?.session ?? null,
    watchedSessions: (app.lastSnapshot?.workers ?? []).map(
      (item) => item.session,
    ),
    wakeSessions: app.lastWakes.map((item) => item.worker.session),
    turns: (app.lastSnapshot?.turns ?? []).map((turn: RunningTurn) => ({
      session: turn.session,
      since: turn.since,
    })),
    lastCheckIns: app.lastCheckIns,
  }),
});

const decodePassReply = Schema.decodeUnknownOption(
  Schema.Struct({
    wakes: Schema.Array(
      Schema.Struct({
        key: Schema.String,
        to: Schema.Literals([
          "working",
          "idle",
          "blocked",
          "done",
          "failed",
          "gone",
        ]),
      }),
    ),
  }),
);

/**
 * The check-ins the spec says are due: every turn that has run the threshold
 * and hasn't had one within the interval, leaving out a worker reported
 * blocked (the throwaway session never reaches the turns at all).
 */
const expectedDue = (snap: Snap, state: State) =>
  snap.turns
    .filter(
      (turn) =>
        !(
          turn.session === workerSession &&
          snap.observedWorkerState === "blocked"
        ),
    )
    .filter((turn) => {
      const last = state.checkIns[turn.session];

      return (
        snap.now - turn.since >= policy.afterMillis &&
        (last === undefined ||
          last.since !== turn.since ||
          snap.now - last.at >= policy.everyMillis)
      );
    })
    .map((turn) => turn.session)
    .toSorted();

/**
 * The model's own record of each turn's last check-in after a step, as the
 * spec has it: a turn that's no longer running is forgotten, and nothing
 * moves while OpenCode is down.
 */
const recordCheckIns = (
  before: State["checkIns"],
  snap: Snap | undefined,
): State["checkIns"] => {
  if (snap === undefined || !snap.openCodeUp) return before;

  const live = new Set(snap.turns.map((turn) => turn.session));

  const kept = Object.fromEntries(
    Object.entries(before).filter(([session]) => live.has(session)),
  );

  for (const seen of snap.lastCheckIns)
    kept[seen.session] = { since: seen.since, at: snap.now };

  return kept;
};

export default test<WorkerOp, State, { watcher: typeof watcher }>({
  id: "worker-watch",
  maxSteps: 24,
  hosts: { watcher },
  state: () => ({
    prevPending: [],
    prevFailed: [],
    prevWorkerWakeState: null,
    checkIns: {},
  }),
  choices(w): Choice<WorkerOp>[] {
    const snap = w.snapshots.watcher;

    return [
      choice<WorkerOp>({ op: "setWorker", state: "working", outcome: null }, 2),
      choice<WorkerOp>({ op: "setWorker", state: "idle", outcome: null }, 2),
      choice<WorkerOp>({
        op: "setWorker",
        state: "idle",
        outcome: "interrupted",
      }),
      choice<WorkerOp>({
        op: "setWorker",
        state: "done",
        outcome: "succeeded",
      }),
      choice<WorkerOp>({ op: "setWorker", state: "blocked", outcome: null }),
      choice<WorkerOp>({ op: "setWorker", state: "failed", outcome: "failed" }),
      choice<WorkerOp>({ op: "setWorker", state: "gone", outcome: null }),
      choice<WorkerOp>({ op: "setTask", mode: "working" }),
      choice<WorkerOp>({ op: "setTask", mode: "needs-you" }),
      choice<WorkerOp>({ op: "setTask", mode: "none" }),
      ...(["newest", "other"] as const).flatMap((which) => [
        choice<WorkerOp>({
          op: "setCoordinator",
          which,
          working: true,
          outcome: null,
        }),
        choice<WorkerOp>({
          op: "setCoordinator",
          which,
          working: false,
          outcome: null,
        }),
        choice<WorkerOp>({
          op: "setCoordinator",
          which,
          working: false,
          outcome: "succeeded",
        }),
      ]),
      choice<WorkerOp>({ op: "touchOtherCoordinator" }, 2),
      choice<WorkerOp>({
        op: "setPermission",
        waiting: snap?.permission !== true,
      }),
      choice<WorkerOp>({
        op: "setWorktreeGone",
        gone: snap?.worktreeGone !== true,
      }),
      choice<WorkerOp>({ op: "setFree", running: true }),
      choice<WorkerOp>({ op: "setFree", running: false }),
      ...(["worker", "free"] as const).flatMap((who) => [
        choice<WorkerOp>({ op: "setVerdict", who, stuck: true }),
        choice<WorkerOp>({ op: "setVerdict", who, stuck: false }),
      ]),
      ...(snap?.openCodeUp === false
        ? [
            choice<WorkerOp>({ op: "serviceUp", newUrl: false }, 2),
            choice<WorkerOp>({ op: "serviceUp", newUrl: true }, 2),
          ]
        : [choice<WorkerOp>({ op: "serviceDown" })]),
      choice<WorkerOp>({ op: "advance", ms: idlePatienceMillis / 2 }),
      choice<WorkerOp>(
        {
          op: "advance",
          ms: Math.max(idlePatienceMillis, nudgeVerifyMillis) + 1,
        },
        2,
      ),
      choice<WorkerOp>({ op: "advance", ms: policy.everyMillis }, 2),
      choice<WorkerOp>({ op: "pass" }),
    ];
  },
  act(w, a) {
    const snap = w.snapshots.watcher;

    w.state = {
      ...w.state,
      prevPending: snap?.pendingKeys ?? [],
      prevFailed: snap?.failedKeys ?? [],
      checkIns: recordCheckIns(w.state.checkIns, snap),
    };
    w.hosts.watcher.send(a);
  },
  reply(w, _sent, reply) {
    const parsed = decodePassReply(reply);

    const workerWake = Option.isSome(parsed)
      ? parsed.value.wakes.find((wake) => wake.key === workerKey)
      : undefined;

    if (workerWake !== undefined) {
      assert(
        w.state.prevWorkerWakeState !== workerWake.to,
        "no-duplicate-coordinator-wake",
        `woke coordinator twice in a row for ${workerKey} -> ${workerWake.to}`,
      );
      w.state = {
        ...w.state,
        prevWorkerWakeState: workerWake.to,
      };
    } else if (
      w.snapshots.watcher?.observedWorkerState === "working" ||
      w.snapshots.watcher?.observedWorkerState === "idle" ||
      w.snapshots.watcher?.workerState === "gone" ||
      // Unlinked from its task it isn't watched, so linking it again is a new sighting
      w.snapshots.watcher?.observedWorkerState === null
    ) {
      w.state = {
        ...w.state,
        prevWorkerWakeState: null,
      };
    }
  },
  check(w) {
    const snap = w.snapshots.watcher;

    // A coordinator is never watched as a worker or reported as one, whichever is newest
    for (const coord of coordSessions) {
      assert(
        !snap.watchedSessions.includes(coord),
        "coordinator-never-a-worker",
        `watched coordinator ${coord} as a worker (chosen: ${snap.coordinator})`,
      );
      assert(
        !snap.wakeSessions.includes(coord),
        "no-worker-update-about-a-coordinator",
        `sent a Worker update about coordinator ${coord} to ${snap.coordinator}`,
      );
    }

    // Never emit nudges while OpenCode is down, and preserve persisted working sessions
    if (!snap.openCodeUp) {
      assert(
        snap.lastNudges.length === 0,
        "no-nudge-when-opencode-down",
        `nudged ${JSON.stringify(snap.lastNudges)} while OpenCode was down`,
      );
      assert(
        JSON.stringify(snap.persistedWorking) ===
          JSON.stringify(snap.lastPersistedBeforeDown),
        "preserve-working-when-down",
        `persisted working changed while down: ${JSON.stringify(snap.lastPersistedBeforeDown)} -> ${JSON.stringify(snap.persistedWorking)}`,
      );
    }

    // Never double-nudge a session already pending or failed
    for (const key of snap.lastNudges) {
      assert(
        !w.state.prevPending.includes(key),
        "no-double-nudge-pending",
        `nudged ${key} while already pending`,
      );

      // Except the check-in after a restart, which killed its background runs
      const restartCheckIn =
        snap.cameBack &&
        snap.lastNudgePrompts.some(
          (each) => each.key === key && each.prompt === restartIdlePrompt,
        );

      assert(
        !w.state.prevFailed.includes(key) || restartCheckIn,
        "no-double-nudge-failed",
        `nudged ${key} while already in failed set`,
      );
    }

    // Every pending headless nudge stays in persistedWorking so a second restart recovers it
    for (const key of snap.pendingKeys) {
      if (key.startsWith("session:")) {
        const id = key.slice("session:".length);

        assert(
          snap.persistedWorking.includes(id),
          "pending-nudge-persisted",
          `pending headless nudge ${id} missing from persistedWorking ${JSON.stringify(snap.persistedWorking)}`,
        );
      }
    }

    // A worker whose worktree was removed is still watched, and never blocked:
    // its unreadable questions and prompts count as nothing waiting
    if (
      snap.worktreeGone &&
      snap.openCodeUp &&
      snap.workerState !== "gone" &&
      snap.taskMode !== "none"
    ) {
      assert(
        snap.watchedSessions.includes(workerSession),
        "removed-worktree-still-watched",
        `worker with a removed worktree dropped from ${JSON.stringify(snap.watchedSessions)}`,
      );
      assert(
        snap.observedWorkerState !== "blocked",
        "removed-worktree-never-blocked",
        `worker with a removed worktree observed as blocked`,
      );
    }

    // A pending permission prompt makes a watched worker blocked
    if (
      snap.permission &&
      !snap.worktreeGone &&
      snap.observedWorkerState !== null
    ) {
      assert(
        snap.observedWorkerState === "blocked",
        "permission-prompt-blocks",
        `worker with a permission prompt observed as ${snap.observedWorkerState}`,
      );
    }

    // A worker going blocked on a permission prompt wakes its owner with what it asks
    if (
      snap.permission &&
      snap.lastWakes.some(
        (wake) => wake.key === workerKey && wake.to === "blocked",
      )
    ) {
      const told = snap.lastWakePrompts.filter((wake) =>
        wake.prompt.includes("permission prompt (bash: git push origin main)"),
      );

      assert(
        told.length === 1,
        "permission-wake-says-what-it-asks",
        `blocked wake prompts didn't name the permission prompt once: ${JSON.stringify(snap.lastWakePrompts)}`,
      );
    }

    // The throwaway check-in session is never checked in on
    assert(
      !snap.lastCheckIns.some((seen) => seen.session === throwawaySession) &&
        !snap.turns.some((turn) => turn.session === throwawaySession),
      "no-check-in-of-a-throwaway",
      `checked in on the throwaway session: ${JSON.stringify(snap.lastCheckIns)}`,
    );

    // Check-ins fire at the threshold, then not again until the next interval
    const due = snap.lastCheckIns.map((seen) => seen.session).toSorted();
    const expected = snap.openCodeUp ? expectedDue(snap, w.state) : [];

    assert(
      JSON.stringify(due) === JSON.stringify(expected),
      "check-ins-on-schedule",
      `at ${snap.now} checked in on ${JSON.stringify(due)}, expected ${JSON.stringify(expected)} (turns ${JSON.stringify(snap.turns)}, last ${JSON.stringify(w.state.checkIns)})`,
    );

    // A stuck verdict wakes its owner, or needs you without one; a fine one neither
    for (const seen of snap.lastCheckIns) {
      if (!seen.stuck) {
        assert(
          seen.wake === null && !seen.needsYou,
          "fine-check-in-wakes-nobody",
          `a fine check-in on ${seen.session} woke ${seen.wake} (needs you: ${seen.needsYou})`,
        );
      } else {
        assert(
          seen.wake === seen.expectedOwner &&
            seen.needsYou === (seen.expectedOwner === null),
          "stuck-check-in-wakes-its-owner",
          `a stuck check-in on ${seen.session} (task ${seen.task}) woke ${seen.wake}, needs you ${seen.needsYou}, expected ${seen.expectedOwner}`,
        );
      }

      // Only a task-linked session takes a task; a session of nobody's needs you when stuck
      if (seen.session === freeSession) {
        assert(
          seen.task === null &&
            seen.wake === null &&
            seen.needsYou === seen.stuck,
          "untasked-check-in-goes-to-you",
          `the untasked session's check-in went to ${seen.wake} with task ${seen.task}`,
        );
      }
    }
  },
});
