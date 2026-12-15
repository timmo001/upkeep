/**
 * A Tear model of taking sessions on. Two coordinators each follow a task, and
 * a local session, a pane agent that isn't named as one of Upkeep's own and a
 * session on another machine are taken on under either task by either
 * coordinator, over and over, while they work, block, finish and go. It
 * drives `Watch.workerSessionsOf`, `Watch.fromPaneWorker`, `Watch.evaluate`,
 * `Watch.routeWorkerWakes` and `Watch.routeHandovers` the way the worker's
 * watcher does, against its own record of which coordinator follows which
 * worker. It checks that a taken-on worker's updates reach the coordinator
 * that took it on last, that the coordinator it moved away from is told
 * which one has it now exactly once, and that a coordinator's own session is
 * never reported as a worker.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import { Match } from "effect";
import type { PaneWorker } from "./Panes";
import {
  coordinatorsOf,
  emptyMemory,
  emptyPersisted,
  evaluate,
  formerCoordinators,
  fromPaneWorker,
  headlessStateOf,
  routeHandovers,
  routeReplies,
  routeWorkerWakes,
  sessionKey,
  taskForSession,
  workerSessionsOf,
  type CoordinatorUnread,
  type ObservedState,
  type ObservedWorker,
  type PersistedState,
  type SessionInfo,
  type Snapshot,
  type WatcherMemory,
} from "./Watch";

const coordIds = ["ses_coord_a", "ses_coord_b"] as const;

type Coord = (typeof coordIds)[number];

/** A local session, a pane agent and a session on another machine. */
const workerIds = ["ses_local", "pane_agent", "ses_remote"] as const;

type WorkerId = (typeof workerIds)[number];

const taskIds = ["tsk_a", "tsk_b"] as const;

type TaskId = (typeof taskIds)[number];

type Op =
  | { op: "take"; worker: WorkerId; coord: Coord; task: TaskId }
  | { op: "setWorker"; worker: WorkerId; state: ObservedState }
  | { op: "archive"; coord: Coord }
  | { op: "unarchive"; coord: Coord }
  | { op: "pass" }
  | { op: "ask"; coord: Coord; task: TaskId }
  | { op: "reply"; task: TaskId }
  | { op: "read"; task: TaskId };

interface Delivered {
  readonly updates: ReadonlyArray<{
    readonly session: string;
    readonly workers: ReadonlyArray<string>;
  }>;
  readonly handovers: ReadonlyArray<{
    readonly session: string;
    readonly lines: ReadonlyArray<{ worker: string; to: string }>;
  }>;
  /** Every worker the pass observed, by id. */
  readonly observed: ReadonlyArray<string>;
  /** The Inbox replies that woke a coordinator, by task. */
  readonly replies: ReadonlyArray<{
    readonly session: string;
    readonly task: string;
    readonly reply: string;
  }>;
}

/** A task's Inbox thread: who sent in it and the person's unread reply. */
interface Thread {
  readonly askers: ReadonlyArray<Coord>;
  readonly replyId: string | null;
}

interface App {
  memory: WatcherMemory;
  persisted: PersistedState;
  now: number;
  passes: number;
  /** The coordinators linked to each task, oldest link first. */
  coordLinks: Map<TaskId, Array<Coord>>;
  /** The task each worker was taken on under, or null. */
  taskOf: Map<WorkerId, TaskId | null>;
  states: Map<WorkerId, ObservedState>;
  archived: Set<Coord>;
  /** For each worker observed last pass, the coordinators linked to its task then. */
  lastSeen: Map<WorkerId, ReadonlyArray<Coord>>;
  delivered: Delivered;
  /** The handovers the model expects this pass, from its own record. */
  expected: ReadonlyArray<{ worker: string; from: string; to: string }>;
  /** What the model expects each observed worker's wake to reach. */
  owners: ReadonlyArray<{ worker: string; owner: string | null }>;
  threads: Map<TaskId, Thread>;
  replyCounter: number;
  /** Where each task's unread reply should go, from the model's own record. */
  recipients: ReadonlyArray<{ task: string; session: string; reply: string }>;
}

interface Snap {
  readonly delivered: Delivered;
  readonly expected: App["expected"];
  readonly owners: App["owners"];
  readonly passes: number;
  readonly threads: ReadonlyArray<{
    readonly task: TaskId;
    readonly replyId: string | null;
  }>;
  readonly recipients: App["recipients"];
  readonly handled: Readonly<Record<string, string>>;
}

const emptyDelivered: Delivered = {
  updates: [],
  handovers: [],
  observed: [],
  replies: [],
};

const lastLive = (
  coords: ReadonlyArray<Coord> | undefined,
  archived: ReadonlySet<Coord>,
): Coord | null =>
  (coords ?? []).filter((coord) => !archived.has(coord)).at(-1) ?? null;

const taskOfApp = (app: App, id: TaskId): Domain.Task => {
  const coordinators: ReadonlyArray<Domain.TaskLink> = (
    app.coordLinks.get(id) ?? []
  ).map((ref, index) => ({
    kind: "session",
    ref,
    machine: null,
    at: 10 + index,
  }));

  const workers: ReadonlyArray<Domain.TaskLink> = workerIds.flatMap(
    (worker, index): ReadonlyArray<Domain.TaskLink> => {
      if (app.taskOf.get(worker) !== id) return [];

      return worker === "pane_agent"
        ? [{ kind: "pane", ref: "w1:p9", machine: null, at: 30 + index }]
        : [
            {
              kind: "session",
              ref: worker,
              machine: worker === "ses_remote" ? "desktop" : null,
              at: 30 + index,
            },
          ];
    },
  );

  return {
    id,
    title: id,
    state: "working",
    summary: null,
    links: [
      ...coordinators,
      ...workers,
      { kind: "thread", ref: `thr_${id}`, machine: null, at: 5 },
    ],
    createdAt: 1,
    updatedAt: 1,
    endedAt: null,
  };
};

const outcomeOf = (state: ObservedState) =>
  Match.value(state).pipe(
    Match.when("done", () => "succeeded" as const),
    Match.when("failed", () => "failed" as const),
    Match.orElse(() => null),
  );

const buildSnapshot = (app: App): Snapshot => {
  const tasks = taskIds.map((id) => taskOfApp(app, id));

  const sessions: ReadonlyArray<SessionInfo> = [
    ...coordIds.flatMap((id): ReadonlyArray<SessionInfo> =>
      app.archived.has(id)
        ? []
        : [
            {
              id,
              parentID: null,
              agent: "coordinator",
              title: id,
              outcome: "succeeded",
              location: { directory: `/work/${id}` },
              time: { updated: 1 },
            },
          ],
    ),
    ...(app.states.get("ses_local") === "gone"
      ? []
      : [
          {
            id: "ses_local",
            parentID: null,
            agent: "build",
            title: "ses_local",
            outcome: outcomeOf(app.states.get("ses_local") ?? "working"),
            location: { directory: "/repo" },
            time: { updated: 1 },
          } satisfies SessionInfo,
        ]),
  ];

  const active = new Set<string>(
    app.states.get("ses_local") === "working" ? ["ses_local"] : [],
  );

  const local: ReadonlyArray<ObservedWorker> = workerSessionsOf(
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
    state: headlessStateOf({
      archived: false,
      active: active.has(info.id),
      waiting: app.states.get("ses_local") === "blocked",
      outcome: info.outcome ?? null,
    }),
    outcome: info.outcome ?? null,
    waitingOn: null,
    task: taskForSession(tasks, info.id),
  }));

  const paneState = app.states.get("pane_agent") ?? "working";

  const paneWorker: PaneWorker = {
    pane: "w1:p9",
    name: null,
    kind: "claude",
    machine: null,
    session: null,
    directory: "/repo",
    title: "claude",
    state: paneState === "failed" ? "done" : paneState,
    worktree: null,
  };

  const pane: ReadonlyArray<ObservedWorker> =
    app.taskOf.get("pane_agent") !== null && paneState !== "gone"
      ? [fromPaneWorker(paneWorker, tasks)]
      : [];

  const remoteState = app.states.get("ses_remote") ?? "working";

  const remote: ReadonlyArray<ObservedWorker> =
    app.taskOf.get("ses_remote") !== null && remoteState !== "gone"
      ? [
          {
            key: "session:desktop:ses_remote",
            mode: "headless",
            session: "ses_remote",
            pane: null,
            name: null,
            machine: "desktop",
            title: "ses_remote",
            directory: "/repo",
            state: remoteState,
            outcome: outcomeOf(remoteState),
            waitingOn: null,
            task:
              tasks.find((task) =>
                task.links.some(
                  (link) =>
                    link.kind === "session" && link.ref === "ses_remote",
                ),
              ) ?? null,
          },
        ]
      : [];

  return {
    openCodeUp: true,
    serviceUrl: "http://127.0.0.1:4100",
    coordinators: coordinatorsOf(sessions, active),
    workers: [...local, ...pane, ...remote],
    openCodeSessions: new Map(
      sessions.map((info) => [
        info.id,
        { active: active.has(info.id), outcome: info.outcome ?? null },
      ]),
    ),
    reachableMachines: new Set([null]),
    turns: [],
    // The desktop always answers here, so a gone ses_remote is gone from a
    // machine that's up, not kept as one offline would be
    reachableWorkerMachines: new Set(["desktop"]),
  };
};

const idOf = (worker: ObservedWorker): string =>
  worker.mode === "pane" ? "pane_agent" : (worker.session ?? "");

const runPass = (app: App): Delivered => {
  const snapshot = buildSnapshot(app);
  const result = evaluate(app.memory, app.persisted, snapshot, app.now);

  // The model's own record of who followed each worker before and follows it now
  const observed = snapshot.workers.map(idOf);

  const expected: Array<App["expected"][number]> = [];
  const owners: Array<App["owners"][number]> = [];

  for (const id of workerIds) {
    const task = app.taskOf.get(id) ?? null;

    if (!observed.includes(id) || task === null) continue;

    const now = lastLive(app.coordLinks.get(task), app.archived);
    const before = lastLive(app.lastSeen.get(id), app.archived);

    owners.push({ worker: id, owner: now });

    if (app.passes > 0 && before !== null && now !== null && before !== now)
      expected.push({ worker: id, from: before, to: now });
  }

  app.lastSeen = new Map(
    workerIds.flatMap((id) => {
      const task = app.taskOf.get(id) ?? null;

      return observed.includes(id) && task !== null
        ? [[id, [...(app.coordLinks.get(task) ?? [])]] as const]
        : [];
    }),
  );

  app.expected = expected;
  app.owners = owners;
  app.memory = result.memory;
  app.persisted = result.persisted;
  app.passes += 1;

  // Inbox replies: read for every open coordinator and the former ones, as the watcher does
  const tasks = taskIds.map((id) => taskOfApp(app, id));
  const replies: Array<Delivered["replies"][number]> = [];
  const recipients: Array<App["recipients"][number]> = [];

  if (snapshot.coordinators.length > 0) {
    const liveIds = new Set(snapshot.coordinators.map((one) => one.session));

    const former = formerCoordinators(
      tasks,
      snapshot.coordinators,
      new Set(snapshot.workers.flatMap((each) => each.session ?? [])),
    );

    const unread: ReadonlyArray<CoordinatorUnread> = [
      ...liveIds,
      ...former,
    ].map((session) => ({
      coordinator: session,
      replies: taskIds.flatMap((id) => {
        const thread = app.threads.get(id);

        return thread?.replyId != null &&
          thread.askers.some((asker) => asker === session)
          ? [{ threadId: `thr_${id}`, subject: null, replyId: thread.replyId }]
          : [];
      }),
    }));

    let handled = app.persisted.handledReplies;

    for (const id of taskIds) {
      const thread = app.threads.get(id);

      if (thread?.replyId == null) continue;

      if (handled[`coordinator:thr_${id}`] === thread.replyId) continue;

      // The task's own coordinator, else the first open one that sent in it, else the first open one
      const session =
        lastLive(app.coordLinks.get(id), app.archived) ??
        coordIds.find(
          (coord) => liveIds.has(coord) && thread.askers.includes(coord),
        ) ??
        coordIds.find((coord) => liveIds.has(coord));

      if (session !== undefined)
        recipients.push({ task: id, session, reply: thread.replyId });
    }

    for (const wake of routeReplies(snapshot.coordinators, tasks, unread)) {
      const fresh = wake.replies.filter(
        (item) => handled[`coordinator:${item.threadId}`] !== item.replyId,
      );

      for (const item of fresh)
        replies.push({
          session: wake.session,
          task: item.threadId.replace("thr_", ""),
          reply: item.replyId,
        });

      handled = Object.fromEntries([
        ...Object.entries(handled),
        ...fresh.map((item) => [`coordinator:${item.threadId}`, item.replyId]),
      ]);
    }

    app.persisted = Object.assign({}, app.persisted, {
      handledReplies: handled,
    });
  }

  app.recipients = recipients;

  app.delivered = {
    updates: routeWorkerWakes(
      snapshot.coordinators,
      result.coordinatorUpdates,
      [],
    ).map((wake) => ({
      session: wake.session,
      workers: wake.updates.map((update) => idOf(update.worker)),
    })),
    handovers: routeHandovers(result.handovers).map((lost) => ({
      session: lost.session,
      lines: lost.handovers.map((each) => ({
        worker: idOf(each.worker),
        to: each.to,
      })),
    })),
    observed,
    replies,
  };

  return app.delivered;
};

const watcher = host<App, Op, Delivered, Snap>({
  open: () => ({
    memory: emptyMemory,
    persisted: emptyPersisted,
    now: 100_000,
    passes: 0,
    coordLinks: new Map<TaskId, Array<Coord>>([
      ["tsk_a", ["ses_coord_a"]],
      ["tsk_b", ["ses_coord_b"]],
    ]),
    taskOf: new Map(workerIds.map((id) => [id, null])),
    states: new Map(workerIds.map((id) => [id, "working"])),
    archived: new Set(),
    lastSeen: new Map(),
    delivered: emptyDelivered,
    expected: [],
    owners: [],
    threads: new Map<TaskId, Thread>([
      ["tsk_a", { askers: ["ses_coord_a"], replyId: null }],
      ["tsk_b", { askers: ["ses_coord_b"], replyId: null }],
    ]),
    replyCounter: 0,
    recipients: [],
  }),
  act: (app, a) => {
    switch (a.op) {
      case "ask": {
        const thread = app.threads.get(a.task);

        if (thread !== undefined && !app.archived.has(a.coord))
          app.threads.set(a.task, {
            ...thread,
            askers: [...new Set([...thread.askers, a.coord])],
          });

        break;
      }

      case "reply": {
        const thread = app.threads.get(a.task);

        // Message ids sort by time, so a later reply sorts after an earlier one
        app.replyCounter += 1;

        if (thread !== undefined)
          app.threads.set(a.task, {
            ...thread,
            replyId: `msg_${String(app.replyCounter).padStart(4, "0")}`,
          });

        break;
      }

      case "read": {
        const thread = app.threads.get(a.task);

        if (thread !== undefined)
          app.threads.set(a.task, { ...thread, replyId: null });

        break;
      }

      case "take": {
        // An archived coordinator can't call the tool
        if (app.archived.has(a.coord)) break;

        // Linked, and the coordinator relinked so it's the newest link
        app.taskOf.set(a.worker, a.task);

        const linked = (app.coordLinks.get(a.task) ?? []).filter(
          (each) => each !== a.coord,
        );

        app.coordLinks.set(a.task, [...linked, a.coord]);
        break;
      }

      case "setWorker":
        app.states.set(a.worker, a.state);
        break;

      case "archive":
        app.archived.add(a.coord);
        break;

      case "unarchive":
        app.archived.delete(a.coord);
        break;

      case "pass":
        break;
    }

    return runPass(app);
  },
  observe: (app) => ({
    delivered: app.delivered,
    expected: app.expected,
    owners: app.owners,
    passes: app.passes,
    threads: taskIds.map((task) => ({
      task,
      replyId: app.threads.get(task)?.replyId ?? null,
    })),
    recipients: app.recipients,
    handled: app.persisted.handledReplies,
  }),
});

export default test<Op, Record<string, never>, { watcher: typeof watcher }>({
  id: "worker-watch-take-on",
  maxSteps: 30,
  hosts: { watcher },
  state: () => ({}),
  choices(): Choice<Op>[] {
    return [
      ...workerIds.flatMap((worker) =>
        coordIds.flatMap((coord) =>
          taskIds.map((task) =>
            choice<Op>({ op: "take", worker, coord, task }, 3),
          ),
        ),
      ),
      ...workerIds.flatMap((worker) =>
        (["working", "idle", "blocked", "done", "failed", "gone"] as const).map(
          (state) => choice<Op>({ op: "setWorker", worker, state }),
        ),
      ),
      ...coordIds.flatMap((coord) => [
        choice<Op>({ op: "archive", coord }),
        choice<Op>({ op: "unarchive", coord }),
      ]),
      choice<Op>({ op: "pass" }, 3),
      ...taskIds.flatMap((task) => [
        choice<Op>({ op: "reply", task }, 2),
        choice<Op>({ op: "read", task }),
        ...coordIds.map((coord) => choice<Op>({ op: "ask", coord, task })),
      ]),
    ];
  },
  act(w, a) {
    w.hosts.watcher.send(a);
  },
  check(w) {
    const snap = w.snapshots.watcher;
    const { delivered } = snap;

    // A coordinator is never reported as a worker, in an update or a handover
    const reported = [
      ...delivered.observed,
      ...delivered.updates.flatMap((wake) => wake.workers),
      ...delivered.handovers.flatMap((lost) =>
        lost.lines.map((line) => line.worker),
      ),
    ];

    for (const id of reported) {
      assert(
        !coordIds.some((coord) => coord === id),
        "coordinator-is-never-a-worker",
        `${id} was reported as a worker`,
      );
    }

    // Every update reaches the coordinator that took the worker on last
    for (const wake of delivered.updates) {
      for (const worker of wake.workers) {
        const owner = snap.owners.find((each) => each.worker === worker)?.owner;

        assert(
          owner === undefined || owner === null || wake.session === owner,
          "taken-worker-updates-reach-its-coordinator",
          `woke ${wake.session} about ${worker}, which ${owner} took on`,
        );
      }
    }

    // The coordinator a worker moved away from is told which has it now, once
    const lines = delivered.handovers.flatMap((lost) =>
      lost.lines.map((line) => ({
        from: lost.session,
        worker: line.worker,
        to: line.to,
      })),
    );

    for (const want of snap.expected) {
      assert(
        lines.some(
          (line) =>
            line.from === want.from &&
            line.worker === want.worker &&
            line.to === want.to,
        ),
        "old-coordinator-is-told",
        `${want.from} wasn't told that ${want.to} has ${want.worker}`,
      );
    }

    assert(
      lines.length === snap.expected.length,
      "handover-told-once-and-only-when-moved",
      `told ${JSON.stringify(lines)} but ${JSON.stringify(snap.expected)} moved`,
    );

    // Each unread reply wakes its task's open coordinator once, even when only an archived one sent in the thread
    for (const want of snap.recipients) {
      const got = delivered.replies.filter((each) => each.task === want.task);

      assert(
        got.length === 1 &&
          got[0]?.session === want.session &&
          got[0].reply === want.reply,
        "reply-wakes-its-open-coordinator",
        `${want.task} reply ${want.reply} should wake ${want.session}, woke ${JSON.stringify(got)}`,
      );
    }

    assert(
      delivered.replies.length === snap.recipients.length,
      "reply-wakes-only-once",
      `woke ${JSON.stringify(delivered.replies)} but only ${JSON.stringify(snap.recipients)} were unread`,
    );
  },
});
