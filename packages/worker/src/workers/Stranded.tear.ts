/**
 * A Tear model of a task left showing Working with nothing working on it: its
 * workers archived or gone and its coordinator idle, as task
 * 01M9XR25DVPSZZ2A13ZHPRDFEB stayed for 11 hours. It drives `Watch.evaluate`
 * and `Watch.routeWorkerWakes` the way the worker's watcher does, through
 * workers moving, finishing, being archived and coming back, the coordinator
 * working and going idle, and time passing. It checks that a worker archived
 * or gone wakes the task's coordinator whatever it was doing before, that a
 * working task with no live worker and an idle coordinator is flagged once it
 * has stayed so for `idlePatienceMillis`, once per stranding, and never while
 * a worker is live or the coordinator works.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import {
  emptyMemory,
  emptyPersisted,
  evaluate,
  idlePatienceMillis,
  routeWorkerWakes,
  sessionKey,
  type ObservedState,
  type ObservedWorker,
  type PersistedState,
  type Snapshot,
  type WatcherMemory,
} from "./Watch";

const coordinator = "ses_coord";
const workerIds = ["ses_worker_a", "ses_worker_b"] as const;

type WorkerId = (typeof workerIds)[number];

/** A worker as OpenCode lists it, or archived, which drops it from the list. */
type WorkerShown = ObservedState | "archived";

const task: Domain.Task = {
  id: "01TASKSTRANDED",
  title: "Run the testing pass",
  state: "working",
  summary: null,
  links: [
    { kind: "session", ref: coordinator, machine: null, at: 1 },
    ...workerIds.map((ref, index) => ({
      kind: "session" as const,
      ref,
      machine: null,
      at: 2 + index,
    })),
  ],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
};

type Op =
  | { op: "setWorker"; worker: WorkerId; state: WorkerShown }
  | { op: "setCoord"; working: boolean }
  | { op: "advance"; ms: number }
  | { op: "pass" };

interface App {
  memory: WatcherMemory;
  persisted: PersistedState;
  now: number;
  workers: Map<WorkerId, WorkerShown>;
  coordWorking: boolean;
  /** What each pass saw and sent, newest last. */
  passes: Array<PassSeen>;
}

interface PassSeen {
  readonly now: number;
  /** The workers' states before and on this pass. */
  readonly before: Readonly<Record<WorkerId, WorkerShown>>;
  readonly after: Readonly<Record<WorkerId, WorkerShown>>;
  readonly coordWorking: boolean;
  /** Workers named in the wake that went to the coordinator. */
  readonly woke: ReadonlyArray<string>;
  readonly flagged: boolean;
}

interface Snap {
  readonly passes: ReadonlyArray<PassSeen>;
}

const live = (state: WorkerShown) =>
  state === "working" || state === "blocked" || state === "idle";

const record = (
  workers: ReadonlyMap<WorkerId, WorkerShown>,
): Record<WorkerId, WorkerShown> => ({
  ses_worker_a: workers.get("ses_worker_a") ?? "idle",
  ses_worker_b: workers.get("ses_worker_b") ?? "idle",
});

const observed = (id: WorkerId, state: ObservedState): ObservedWorker => ({
  key: sessionKey(id),
  mode: "headless",
  session: id,
  pane: null,
  name: null,
  machine: null,
  title: id,
  directory: "/work",
  state,
  outcome: null,
  waitingOn: null,
  task,
});

const pass = (app: App) => {
  const before = app.passes.at(-1)?.after ?? null;

  const workers = workerIds.flatMap((id) => {
    const state = app.workers.get(id) ?? "idle";

    return state === "archived" ? [] : [observed(id, state)];
  });

  const coordinators = [
    {
      session: coordinator,
      title: "Coordinator",
      directory: "/work",
      working: app.coordWorking,
      outcome: null,
    },
  ];

  const snapshot: Snapshot = {
    openCodeUp: true,
    serviceUrl: "http://127.0.0.1:4096",
    coordinators,
    workers,
    openCodeSessions: new Map(
      workers.map((worker) => [
        worker.session ?? "",
        { active: worker.state === "working", outcome: null },
      ]),
    ),
    reachableMachines: new Set([null]),
    turns: [],
    reachableWorkerMachines: new Set(),
    service: { id: "service-1", startedAt: 0 },
    tasks: [task],
  };

  const result = evaluate(app.memory, app.persisted, snapshot, app.now);

  app.memory = result.memory;
  app.persisted = result.persisted;

  const wakes = routeWorkerWakes(
    coordinators,
    result.coordinatorUpdates,
    result.failedNudges.filter((failed) => failed.role === "worker"),
    result.strandedTasks,
  );

  const after = record(app.workers);

  app.passes.push({
    now: app.now,
    before: before ?? after,
    after,
    coordWorking: app.coordWorking,
    woke: wakes.flatMap((wake) =>
      wake.session === coordinator
        ? wake.updates.flatMap((update) => update.worker.session ?? [])
        : [],
    ),
    flagged: wakes.some(
      (wake) =>
        wake.session === coordinator &&
        wake.stranded.some((one) => one.id === task.id),
    ),
  });
};

const watcher = host<App, Op, null, Snap>({
  open: () => {
    const app: App = {
      memory: emptyMemory,
      persisted: emptyPersisted,
      now: 1_000_000,
      workers: new Map(workerIds.map((id) => [id, "working" as const])),
      coordWorking: false,
      passes: [],
    };

    // The watcher seeds on its first pass, as it does when the worker starts
    pass(app);

    return app;
  },
  act: (app, action) => {
    switch (action.op) {
      case "setWorker":
        app.workers.set(action.worker, action.state);
        break;
      case "setCoord":
        app.coordWorking = action.working;
        break;
      case "advance":
        app.now += action.ms;
        break;
      case "pass":
        pass(app);
        break;
    }

    return null;
  },
  observe: (app) => ({ passes: [...app.passes] }),
});

export default test<Op, Record<string, never>, { watcher: typeof watcher }>({
  id: "watch-stranded-task",
  maxSteps: 30,
  hosts: { watcher },
  state: () => ({}),
  choices(): Choice<Op>[] {
    return [
      ...workerIds.flatMap((worker) =>
        (["working", "idle", "done", "gone", "archived"] as const).map(
          (state) => choice<Op>({ op: "setWorker", worker, state }),
        ),
      ),
      choice<Op>({ op: "setCoord", working: true }),
      choice<Op>({ op: "setCoord", working: false }, 2),
      choice<Op>({ op: "advance", ms: idlePatienceMillis / 2 }, 2),
      choice<Op>({ op: "advance", ms: idlePatienceMillis * 3 }),
      choice<Op>({ op: "pass" }, 4),
    ];
  },
  act(w, action) {
    w.hosts.watcher.send(action);
  },
  check(w) {
    const passes = w.snapshots.watcher.passes;
    const latest = passes.at(-1);

    if (latest === undefined || passes.length < 2) return;

    // 1. A worker archived or gone since the last pass wakes the coordinator
    for (const id of workerIds) {
      const was = latest.before[id];
      const now = latest.after[id];
      const left = now === "archived" || now === "gone";
      const wasThere = was !== "archived" && was !== "gone";

      assert(
        !(left && wasThere) || latest.woke.includes(id),
        "gone-wakes-coordinator",
        `${id} went from ${was} to ${now} without waking its coordinator`,
      );
    }

    // 2. Flagged only while nothing works on it
    const nothingLive = workerIds.every((id) => !live(latest.after[id]));

    assert(
      !latest.flagged || (nothingLive && !latest.coordWorking),
      "no-false-flag",
      `flagged with ${JSON.stringify(latest.after)} and the coordinator ${latest.coordWorking ? "working" : "idle"}`,
    );

    // 3. Flagged once a stranding has lasted idlePatienceMillis, once only.
    // The stranding is the run of passes at the end where nothing worked on it
    const run: Array<PassSeen> = [];

    for (const seen of passes.toReversed()) {
      if (workerIds.some((id) => live(seen.after[id])) || seen.coordWorking)
        break;

      run.unshift(seen);
    }

    const first = run[0];

    if (first === undefined) return;

    const flags = run.filter((seen) => seen.flagged).length;

    assert(
      flags <= 1,
      "flagged-once",
      `a stranding was flagged ${flags} times`,
    );

    // A pass after the one that crossed the patience must have flagged by then
    const due = run.findIndex(
      (seen) => seen.now - first.now >= idlePatienceMillis,
    );

    if (due !== -1)
      assert(
        run.slice(0, due + 1).some((seen) => seen.flagged),
        "stranded-flagged",
        `nothing worked on the task for ${Math.round((latest.now - first.now) / 1000)} s and it wasn't flagged`,
      );
  },
});
