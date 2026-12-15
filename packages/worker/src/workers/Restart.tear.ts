/**
 * A Tear model of how the worker watcher (`Watch.evaluate`) checks in on the
 * workers an OpenCode service restart leaves behind. A restart can keep the
 * service's address, so it's seen by the service's identity changing. Its
 * background shells were the service's children, so they die with it: every
 * idle worker is checked in on once, unless its task waits on the person. A
 * turn the restart left showing working, or one showing working with no change
 * and nothing running for `staleWorkingMillis`, is dead: it's interrupted
 * first, then checked in on, and only a change to its session after the
 * check-in counts as it taking it. A live turn is never interrupted, and a
 * dead turn whose check-in didn't take is told once, not every pass.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import {
  emptyMemory,
  emptyPersisted,
  evaluate,
  idlePatienceMillis,
  nudgeVerifyMillis,
  restartIdlePrompt,
  restartWorkerPrompt,
  sessionKey,
  staleWorkingMillis,
  staleWorkingPrompt,
  type ObservedState,
  type ObservedWorker,
  type PersistedState,
  type SessionOutcome,
  type Snapshot,
  type WatcherMemory,
} from "./Watch";

type TaskMode = "working" | "needs-you";

type Op =
  | { op: "restart"; deadTurn: boolean }
  | { op: "startTurn" }
  | { op: "endTurn"; outcome: SessionOutcome | null }
  | { op: "progress" }
  | { op: "setRunning"; running: boolean }
  | { op: "setTask"; mode: TaskMode }
  | { op: "takeNudge" }
  | { op: "advance"; ms: number }
  | { op: "pass" };

interface NudgeSeen {
  readonly key: string;
  readonly prompt: string;
  readonly interrupt: boolean;
}

interface PendingSeen {
  readonly key: string;
  readonly nudgedAt: number;
  readonly interrupted: boolean;
}

interface App {
  memory: WatcherMemory;
  persisted: PersistedState;
  now: number;
  services: number;
  serviceStartedAt: number;
  justRestarted: boolean;
  state: "working" | "idle" | "done";
  outcome: SessionOutcome | null;
  since: number;
  updated: number;
  running: boolean;
  taskMode: TaskMode;
  /** Whether the worker's turn was dead when the pass ran. */
  dead: boolean;
  observed: ObservedState | null;
  nudges: ReadonlyArray<NudgeSeen>;
  failed: ReadonlyArray<string>;
}

interface Snap {
  readonly now: number;
  readonly updated: number;
  readonly justRestarted: boolean;
  readonly dead: boolean;
  readonly taskMode: TaskMode;
  readonly observed: ObservedState | null;
  readonly nudges: ReadonlyArray<NudgeSeen>;
  readonly failed: ReadonlyArray<string>;
  readonly pending: ReadonlyArray<PendingSeen>;
  readonly failedKeys: ReadonlyArray<string>;
}

interface State {
  readonly prevPending: ReadonlyArray<PendingSeen>;
  readonly prevFailed: ReadonlyArray<string>;
}

const workerSession = "ses_worker_1";
const coordSession = "ses_coord_1";
const workerKey = sessionKey(workerSession);

const taskFor = (mode: TaskMode): Domain.Task => ({
  id: "01TASKRESTART",
  title: "Run the Tear suite",
  state: mode,
  summary: null,
  links: [
    { kind: "session", ref: workerSession, machine: null, at: 1 },
    { kind: "session", ref: coordSession, machine: null, at: 1 },
  ],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
});

/** A dead turn as the spec has it: begun before the service started, or quiet with nothing running. */
const deadOf = (app: App) =>
  app.state === "working" &&
  (app.since < app.serviceStartedAt ||
    (app.now - app.updated >= staleWorkingMillis && !app.running));

/** The pass's snapshot, as `readOpenCode` builds it for this machine. */
const snapshotOf = (app: App): Snapshot => {
  const task = taskFor(app.taskMode);

  const worker: ObservedWorker = {
    key: workerKey,
    mode: "headless",
    session: workerSession,
    pane: null,
    name: null,
    machine: null,
    title: "Worker 1",
    directory: "/repo",
    state: app.state,
    outcome: app.outcome,
    waitingOn: null,
    task,
    activity: { since: app.since, updated: app.updated, running: app.running },
  };

  return {
    openCodeUp: true,
    serviceUrl: "http://127.0.0.1:4100",
    coordinators: [
      {
        session: coordSession,
        title: "Coordinator",
        directory: "/home",
        working: false,
        outcome: "succeeded",
      },
    ],
    workers: [worker],
    openCodeSessions: new Map([
      [
        workerSession,
        { active: app.state === "working", outcome: app.outcome },
      ],
      [coordSession, { active: false, outcome: "succeeded" }],
    ]),
    reachableMachines: new Set([null]),
    turns: [],
    reachableWorkerMachines: new Set(),
    service: { id: `svc-${app.services}`, startedAt: app.serviceStartedAt },
  };
};

const runPass = (app: App) => {
  app.dead = deadOf(app);

  const snapshot = snapshotOf(app);
  const result = evaluate(app.memory, app.persisted, snapshot, app.now);

  app.memory = result.memory;
  app.persisted = result.persisted;
  app.observed = snapshot.workers[0]?.state ?? null;

  app.nudges = result.nudges.map((nudge) => ({
    key: nudge.key,
    prompt: nudge.prompt,
    interrupt: nudge.interrupt === true,
  }));

  app.failed = result.failedNudges.map((failed) => failed.key);

  return { nudges: app.nudges.map((nudge) => nudge.key) };
};

const startTurn = (app: App) => {
  app.state = "working";
  app.outcome = null;
  app.since = app.now;
  app.updated = app.now;
};

const watcher = host<App, Op, { nudges: ReadonlyArray<string> }, Snap>({
  open: () => {
    const app: App = {
      memory: emptyMemory,
      persisted: emptyPersisted,
      now: 100_000,
      services: 0,
      serviceStartedAt: 0,
      justRestarted: false,
      state: "working",
      outcome: null,
      since: 100_000,
      updated: 100_000,
      running: true,
      taskMode: "working",
      dead: false,
      observed: null,
      nudges: [],
      failed: [],
    };

    // The watcher has already seen this service once
    runPass(app);

    return app;
  },
  act: (app, a) => {
    // Only the pass right after a restart sees it
    app.justRestarted = false;

    switch (a.op) {
      case "restart":
        app.services += 1;
        app.serviceStartedAt = app.now;
        app.justRestarted = true;
        // Background shells were the old service's children
        app.running = false;

        if (app.state === "working" && !a.deadTurn) {
          app.state = "idle";
          app.outcome = "interrupted";
        }

        return runPass(app);

      case "startTurn":
        startTurn(app);

        return runPass(app);

      case "endTurn":
        if (app.state === "working") {
          app.state = a.outcome === "succeeded" ? "done" : "idle";
          app.outcome = a.outcome;
          app.updated = app.now;
        }

        return runPass(app);

      case "progress":
        if (app.state === "working") app.updated = app.now;

        return runPass(app);

      case "setRunning":
        app.running = a.running;

        return runPass(app);

      case "setTask":
        app.taskMode = a.mode;

        return runPass(app);

      case "takeNudge":
        // The session takes the check-in: a new turn that changes the session
        if (app.memory.pendingNudges.has(workerKey)) startTurn(app);

        return runPass(app);

      case "advance":
        app.now += a.ms;

        return runPass(app);

      case "pass":
        return runPass(app);
    }
  },
  observe: (app) => ({
    now: app.now,
    updated: app.updated,
    justRestarted: app.justRestarted,
    dead: app.dead,
    taskMode: app.taskMode,
    observed: app.observed,
    nudges: app.nudges,
    failed: app.failed,
    pending: [...app.memory.pendingNudges.values()].map((pending) => ({
      key: pending.key,
      nudgedAt: pending.nudgedAt,
      interrupted: pending.interrupted === true,
    })),
    failedKeys: [...app.memory.nudgeFailed],
  }),
});

export default test<Op, State, { watcher: typeof watcher }>({
  id: "worker-watch-restart",
  maxSteps: 24,
  hosts: { watcher },
  state: () => ({ prevPending: [], prevFailed: [] }),
  choices(): Choice<Op>[] {
    return [
      choice<Op>({ op: "restart", deadTurn: false }, 2),
      choice<Op>({ op: "restart", deadTurn: true }, 2),
      choice<Op>({ op: "startTurn" }),
      choice<Op>({ op: "endTurn", outcome: null }),
      choice<Op>({ op: "endTurn", outcome: "succeeded" }),
      choice<Op>({ op: "progress" }),
      choice<Op>({ op: "setRunning", running: true }),
      choice<Op>({ op: "setRunning", running: false }),
      choice<Op>({ op: "setTask", mode: "working" }),
      choice<Op>({ op: "setTask", mode: "needs-you" }),
      choice<Op>({ op: "takeNudge" }, 2),
      choice<Op>({ op: "advance", ms: idlePatienceMillis + 1 }),
      choice<Op>({ op: "advance", ms: nudgeVerifyMillis + 1 }),
      choice<Op>({ op: "advance", ms: staleWorkingMillis + 1 }, 2),
      choice<Op>({ op: "pass" }),
    ];
  },
  act(w, a) {
    // The step before this one's leftovers, read by `check`
    w.state = {
      prevPending: w.snapshots.watcher?.pending ?? [],
      prevFailed: w.snapshots.watcher?.failedKeys ?? [],
    };
    w.hosts.watcher.send(a);
  },
  check(w) {
    const snap = w.snapshots.watcher;
    const nudge = snap.nudges.find((each) => each.key === workerKey);

    const wasPending = w.state.prevPending.find(
      (each) => each.key === workerKey,
    );

    // A restart checks in on the idle worker it left, unless its task waits on you
    if (
      snap.justRestarted &&
      snap.observed === "idle" &&
      snap.taskMode !== "needs-you" &&
      wasPending === undefined
    )
      assert(
        nudge !== undefined &&
          (nudge.prompt === restartIdlePrompt ||
            nudge.prompt === restartWorkerPrompt),
        "restart-checks-in-idle",
        `idle worker after a restart got ${JSON.stringify(nudge)}`,
      );

    // A dead turn is interrupted, then checked in on, once
    if (
      snap.dead &&
      wasPending === undefined &&
      !w.state.prevFailed.includes(workerKey)
    )
      assert(
        nudge?.interrupt === true && nudge.prompt === staleWorkingPrompt,
        "dead-turn-interrupted",
        `dead turn at ${snap.now} got ${JSON.stringify(nudge)}`,
      );

    // A live turn is never interrupted, and a dead one that didn't take isn't told again
    if (nudge?.interrupt === true) {
      assert(
        snap.dead,
        "never-interrupt-a-live-turn",
        `interrupted a live turn at ${snap.now}`,
      );
      assert(
        !w.state.prevFailed.includes(workerKey),
        "dead-turn-told-once",
        "interrupted again after its check-in didn't take",
      );
    }

    // An interrupted check-in counts as taken only once the session changed
    if (
      wasPending?.interrupted === true &&
      !snap.pending.some((each) => each.key === workerKey) &&
      !snap.failed.includes(workerKey)
    )
      assert(
        snap.updated > wasPending.nudgedAt,
        "interrupted-check-in-confirmed-by-change",
        `cleared an interrupted check-in from ${wasPending.nudgedAt} with no change since (updated ${snap.updated})`,
      );
  },
});
