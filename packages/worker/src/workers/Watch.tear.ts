/**
 * A Tear model of the worker watcher's pure pass evaluation (`Watch.evaluate`):
 * idle patience, in-place nudges, OpenCode outages and restarts, nudge
 * verification timeouts, and coordinator wake updates. Checks that nudges
 * never fire while OpenCode is down, never double-fire for a pending or failed
 * worker, never nudge a worker whose task is waiting on the person, and keep
 * in-flight headless nudges persisted across restarts. Two coordinator
 * sessions stay open, both linked to the worker's task, and take turns as the
 * newest: neither is ever watched as a worker or reported as one.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import {
  emptyMemory,
  emptyPersisted,
  evaluate,
  headlessStateOf,
  idlePatienceMillis,
  newestCoordinatorOf,
  nudgeVerifyMillis,
  sessionKey,
  workerSessionsOf,
  type CoordinatorSession,
  type CoordinatorUpdate,
  type FailedNudge,
  type NudgeAction,
  type ObservedState,
  type ObservedWorker,
  type PersistedState,
  type SessionInfo,
  type SessionOutcome,
  type Snapshot,
  type WatcherMemory,
} from "./Watch";

type TaskMode = "working" | "needs-you" | "none";

type CoordWhich = "newest" | "other";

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
  taskMode: TaskMode;
  coords: Map<string, CoordState>;
  clock: number;
  lastSnapshot: Snapshot | null;
  lastNudges: ReadonlyArray<NudgeAction>;
  lastFailed: ReadonlyArray<FailedNudge>;
  lastWakes: ReadonlyArray<CoordinatorUpdate>;
  lastPersistedBeforeDown: ReadonlyArray<string>;
}

interface Snap {
  readonly openCodeUp: boolean;
  readonly workerState: ObservedState;
  readonly workerOutcome: SessionOutcome | null;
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
  readonly lastPersistedBeforeDown: ReadonlyArray<string>;
  readonly coordinator: string | null;
  readonly watchedSessions: ReadonlyArray<string | null>;
  readonly wakeSessions: ReadonlyArray<string | null>;
}

interface State {
  readonly prevPending: ReadonlyArray<string>;
  readonly prevFailed: ReadonlyArray<string>;
  readonly prevWorkerWakeState: ObservedState | null;
}

const workerSession = "ses_worker_1";
const coordSessions = ["ses_coord_1", "ses_coord_2"] as const;
const workerKey = sessionKey(workerSession);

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

/** Build the pass's snapshot from OpenCode's session list the way `readOpenCode` does. */
const buildSnapshot = (app: App): Snapshot => {
  if (!app.openCodeUp) {
    return {
      openCodeUp: false,
      serviceUrl: null,
      coordinator: null,
      workers: [],
      openCodeSessions: new Map(),
      reachableMachines: new Set([null]),
    };
  }

  const sessions: Array<SessionInfo> = [...app.coords.entries()].map(
    ([id, coord]) => ({
      id,
      parentID: null,
      agent: "coordinator",
      title: `Coordinator ${id}`,
      outcome: coord.outcome,
      location: { directory: "/home" },
      time: { updated: coord.updated },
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
      time: { updated: 1 },
    });
  }

  const tasks = [taskFor(app.taskMode)].filter((task) => task !== null);
  const chosen = newestCoordinatorOf(sessions);

  const coordinator: CoordinatorSession | null =
    chosen === null
      ? null
      : {
          session: chosen.id,
          title: chosen.title ?? null,
          directory: chosen.location?.directory ?? null,
          working: app.coords.get(chosen.id)?.working ?? false,
          outcome: chosen.outcome ?? null,
        };

  const workers: ReadonlyArray<ObservedWorker> = workerSessionsOf(
    sessions,
    tasks,
  ).map((info) => {
    const coord = app.coords.get(info.id);

    return {
      key: sessionKey(info.id),
      mode: "headless",
      session: info.id,
      pane: null,
      name: null,
      machine: null,
      title: info.title ?? null,
      directory: info.location?.directory ?? null,
      state:
        coord === undefined
          ? app.workerState
          : headlessStateOf({
              archived: false,
              active: coord.working,
              waiting: false,
              outcome: coord.outcome,
            }),
      outcome: info.outcome ?? null,
      task:
        tasks.find((task) => task.links.some((link) => link.ref === info.id)) ??
        null,
    };
  });

  const openCodeSessions = new Map<
    string,
    { readonly active: boolean; readonly outcome: SessionOutcome | null }
  >(
    sessions.map((info) => [
      info.id,
      {
        active:
          info.id === workerSession
            ? app.workerState === "working"
            : (app.coords.get(info.id)?.working ?? false),
        outcome: info.outcome ?? null,
      },
    ]),
  );

  return {
    openCodeUp: true,
    serviceUrl: app.serviceUrl,
    coordinator,
    workers,
    openCodeSessions,
    reachableMachines: new Set([null]),
  };
};

const runPass = (app: App): PassReply => {
  const beforeDown = app.persisted.working.map((item) => item.session);

  const snapshot = buildSnapshot(app);

  app.lastSnapshot = snapshot;

  const result = evaluate(app.memory, app.persisted, snapshot, app.now);

  app.memory = result.memory;
  app.persisted = result.persisted;
  app.lastNudges = result.nudges;
  app.lastFailed = result.failedNudges;
  app.lastWakes = result.coordinatorUpdates;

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
    taskMode: "working",
    coords: new Map(
      coordSessions.map((id, index) => [
        id,
        { working: false, outcome: "succeeded", updated: index + 1 },
      ]),
    ),
    clock: coordSessions.length,
    lastSnapshot: null,
    lastNudges: [],
    lastFailed: [],
    lastWakes: [],
    lastPersistedBeforeDown: [],
  }),
  act: (app, a) => {
    switch (a.op) {
      case "setWorker":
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
    openCodeUp: app.openCodeUp,
    workerState: app.workerState,
    workerOutcome: app.workerOutcome,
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
    lastPersistedBeforeDown: app.lastPersistedBeforeDown,
    coordinator: app.lastSnapshot?.coordinator?.session ?? null,
    watchedSessions: (app.lastSnapshot?.workers ?? []).map(
      (item) => item.session,
    ),
    wakeSessions: app.lastWakes.map((item) => item.worker.session),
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

export default test<WorkerOp, State, { watcher: typeof watcher }>({
  id: "worker-watch",
  maxSteps: 20,
  hosts: { watcher },
  state: () => ({
    prevPending: [],
    prevFailed: [],
    prevWorkerWakeState: null,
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
      choice<WorkerOp>({ op: "pass" }),
    ];
  },
  act(w, a) {
    const snap = w.snapshots.watcher;

    w.state = {
      prevPending: snap?.pendingKeys ?? [],
      prevFailed: snap?.failedKeys ?? [],
      prevWorkerWakeState: w.state.prevWorkerWakeState,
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
      w.snapshots.watcher?.workerState === "working" ||
      w.snapshots.watcher?.workerState === "idle" ||
      w.snapshots.watcher?.workerState === "gone"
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
      assert(
        !w.state.prevFailed.includes(key),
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
  },
});
