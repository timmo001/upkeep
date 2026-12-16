/**
 * A Tear model of the watcher with two coordinators open side by side, each
 * with its own tasks and workers, plus a task linked to both, a task with no
 * coordinator and a worker with no task. It drives `Watch.evaluate`,
 * `Watch.routeWorkerWakes` and `Watch.routeReplies` the way the worker's
 * watcher does, through overlapping worker moves, Inbox replies, archiving
 * and touching coordinators, and OpenCode restarts. It checks, against its
 * own record of who owns what, that every worker update and Inbox reply wakes
 * the right coordinator and no other, each coordinator once a pass, that a
 * task whose coordinator was archived falls back to the newest one, and that
 * a restart nudges every coordinator that was working. A finished run's
 * agent, whose session has ended, asks in threads of its own and in a
 * task's: your replies there go to a coordinator the same way, with the
 * prompt naming the run, never to the run's session, and with no
 * coordinator open the thread is told so instead, once a reply.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import { Match, Option, Schema } from "effect";
import {
  coordinatorReplyPrompt,
  coordinatorsOf,
  emptyMemory,
  emptyPersisted,
  evaluate,
  headlessStateOf,
  idlePatienceMillis,
  nudgeVerifyMillis,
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
  type SessionOutcome,
  type Snapshot,
  type WatcherMemory,
  withHandledReplies,
} from "./Watch";

const coordIds = ["ses_coord_a", "ses_coord_b"] as const;

type Coord = (typeof coordIds)[number];

const workerIds = [
  "ses_worker_a",
  "ses_worker_b",
  "ses_worker_shared",
  "ses_worker_none",
  "ses_worker_loose",
] as const;

type WorkerId = (typeof workerIds)[number];

const threadIds = [
  "thr_a",
  "thr_b",
  "thr_shared",
  "thr_none",
  "thr_loose",
  "thr_run",
] as const;

type ThreadId = (typeof threadIds)[number];

/** A finished run left for you, whose agent's session has ended. */
const endedRun = {
  run: "run_heal",
  session: "ses_run_ended",
  directory: "/work/upkeep-agent-heal-1",
} as const;

/** The threads that run's agent asked in: its own, and a task's. */
const runThreads = [
  "thr_run",
  "thr_a",
] as const satisfies ReadonlyArray<ThreadId>;

/** Who owns what, as `worker_start` would have linked it. */
interface TaskPlan {
  readonly id: string;
  readonly worker: WorkerId;
  readonly thread: ThreadId;
  /** Coordinators linked to the task, oldest link first. */
  readonly coordinators: ReadonlyArray<Coord>;
}

const plans: ReadonlyArray<TaskPlan> = [
  {
    id: "tsk_a",
    worker: "ses_worker_a",
    thread: "thr_a",
    coordinators: ["ses_coord_a"],
  },
  {
    id: "tsk_b",
    worker: "ses_worker_b",
    thread: "thr_b",
    coordinators: ["ses_coord_b"],
  },
  {
    id: "tsk_shared",
    worker: "ses_worker_shared",
    thread: "thr_shared",
    coordinators: ["ses_coord_a", "ses_coord_b"],
  },
  {
    id: "tsk_none",
    worker: "ses_worker_none",
    thread: "thr_none",
    coordinators: [],
  },
];

const tasks: ReadonlyArray<Domain.Task> = plans.map((plan) => ({
  id: plan.id,
  title: plan.id,
  state: "working",
  summary: null,
  links: [
    ...plan.coordinators.map((ref, index) => ({
      kind: "session" as const,
      ref,
      machine: null,
      at: 10 + index,
    })),
    { kind: "session", ref: plan.worker, machine: null, at: 20 },
    { kind: "thread", ref: plan.thread, machine: null, at: 20 },
  ],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
}));

type Op =
  | { op: "setWorker"; worker: WorkerId; state: ObservedState }
  | {
      op: "setCoord";
      coord: Coord;
      working: boolean;
      outcome: SessionOutcome | null;
    }
  | { op: "archive"; coord: Coord }
  | { op: "unarchive"; coord: Coord }
  | { op: "touch"; coord: Coord }
  | { op: "reply"; thread: ThreadId; asker: Coord }
  | { op: "runReply"; thread: (typeof runThreads)[number] }
  | { op: "read"; thread: ThreadId }
  | { op: "serviceDown" }
  | { op: "serviceUp"; newUrl: boolean }
  | { op: "advance"; ms: number }
  | { op: "pass" };

interface CoordState {
  working: boolean;
  outcome: SessionOutcome | null;
  updated: number;
  archived: boolean;
}

interface Thread {
  readonly askers: ReadonlySet<string>;
  readonly replyId: string | null;
}

/** What one pass sent: each prompt with the coordinator it went to. */
interface Delivered {
  readonly updates: ReadonlyArray<{
    readonly session: string;
    readonly workers: ReadonlyArray<string>;
    readonly failed: ReadonlyArray<string>;
  }>;
  readonly replies: ReadonlyArray<{
    readonly session: string;
    readonly threads: ReadonlyArray<{ thread: string; reply: string }>;
    /** Whether its prompt names the ended run and says not to wake it. */
    readonly namesRun: boolean;
  }>;
  /** Replies to the ended run told that no coordinator here can act. */
  readonly told: ReadonlyArray<{ thread: string; reply: string }>;
  readonly coordinatorNudges: ReadonlyArray<string>;
}

interface App {
  memory: WatcherMemory;
  persisted: PersistedState;
  now: number;
  openCodeUp: boolean;
  serviceUrl: string;
  urlCounter: number;
  clock: number;
  replyCounter: number;
  workers: Map<string, ObservedState>;
  coords: Map<Coord, CoordState>;
  threads: Map<ThreadId, Thread>;
  delivered: Delivered;
  /** Pending and failed nudge keys before the last pass. */
  pendingBefore: ReadonlyArray<string>;
  failedBefore: ReadonlyArray<string>;
  /** Coordinators persisted as working before the last pass. */
  workingBefore: ReadonlyArray<string>;
  /** Whether the pass before the last one saw OpenCode down. */
  wasDown: boolean;
}

interface Snap {
  readonly openCodeUp: boolean;
  readonly wasDown: boolean;
  readonly coords: ReadonlyArray<{
    readonly id: Coord;
    readonly working: boolean;
    readonly outcome: SessionOutcome | null;
    readonly updated: number;
    readonly archived: boolean;
  }>;
  readonly threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly askers: ReadonlyArray<string>;
    readonly replyId: string | null;
  }>;
  readonly delivered: Delivered;
  readonly pendingBefore: ReadonlyArray<string>;
  readonly failedBefore: ReadonlyArray<string>;
  readonly workingBefore: ReadonlyArray<string>;
}

const emptyDelivered: Delivered = {
  updates: [],
  replies: [],
  told: [],
  coordinatorNudges: [],
};

const outcomeOf = (state: ObservedState): SessionOutcome | null =>
  Match.value(state).pipe(
    Match.when("done", (): SessionOutcome => "succeeded"),
    Match.when("failed", (): SessionOutcome => "failed"),
    Match.orElse(() => null),
  );

/** OpenCode's unarchived session list, as `readOpenCode` asks for it. */
const sessionsOf = (app: App): ReadonlyArray<SessionInfo> => [
  ...[...app.coords].flatMap(([id, coord]): ReadonlyArray<SessionInfo> =>
    coord.archived
      ? []
      : [
          {
            id,
            parentID: null,
            agent: "coordinator",
            title: id,
            outcome: coord.outcome,
            location: { directory: `/work/${id}` },
            time: { updated: coord.updated },
          },
        ],
  ),
  ...[...app.workers].flatMap(([id, state]): ReadonlyArray<SessionInfo> =>
    state === "gone"
      ? []
      : [
          {
            id,
            parentID: null,
            agent: "build",
            title: id,
            outcome: outcomeOf(state),
            location: { directory: "/repo" },
            time: { updated: 1 },
            metadata: { upkeep: { worker: true } },
          },
        ],
  ),
];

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

  const active = new Set<string>([
    ...[...app.coords].flatMap(([id, coord]) => (coord.working ? [id] : [])),
    ...[...app.workers].flatMap(([id, state]) =>
      state === "working" ? [id] : [],
    ),
  ]);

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
    state: headlessStateOf({
      archived: false,
      active: active.has(info.id),
      waiting: app.workers.get(info.id) === "blocked",
      outcome: info.outcome ?? null,
    }),
    outcome: info.outcome ?? null,
    waitingOn: null,
    task: taskForSession(tasks, info.id),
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
    turns: [],
    reachableWorkerMachines: new Set(),
  };
};

/** One watcher pass, as `InboxReplies.follow` runs it. */
const runPass = (app: App): Delivered => {
  app.pendingBefore = [...app.memory.pendingNudges.keys()];
  app.failedBefore = [...app.memory.nudgeFailed];

  app.workingBefore = app.persisted.working
    .filter((item) => item.role === "coordinator")
    .map((item) => item.session);

  const snapshot = buildSnapshot(app);
  const result = evaluate(app.memory, app.persisted, snapshot, app.now);

  app.memory = result.memory;
  app.persisted = result.persisted;

  const coordinatorNudges = result.nudges.flatMap((nudge) =>
    nudge.role === "coordinator" && nudge.session !== null
      ? [nudge.session]
      : [],
  );

  // The ended run's threads with your unread reply, marked with the run
  const runUnread: ReadonlyArray<CoordinatorUnread> = snapshot.openCodeUp
    ? [
        {
          coordinator: endedRun.session,
          replies: runThreads.flatMap((threadId) => {
            const thread = app.threads.get(threadId);

            return thread?.replyId != null &&
              thread.askers.has(endedRun.session)
              ? [
                  {
                    threadId,
                    subject: null,
                    replyId: thread.replyId,
                    run: endedRun,
                  },
                ]
              : [];
          }),
        },
      ]
    : [];

  if (!snapshot.openCodeUp || snapshot.coordinators.length === 0) {
    // With nobody to pass it to, the run's thread is told so, once a reply
    const told = runUnread.flatMap((each) =>
      each.replies.flatMap((item) =>
        app.persisted.handledReplies[`coordinator:${item.threadId}`] ===
        item.replyId
          ? []
          : [{ thread: item.threadId, reply: item.replyId }],
      ),
    );

    app.persisted = withHandledReplies(
      app.persisted,
      told.map((item) => [`coordinator:${item.thread}`, item.reply] as const),
    );
    app.delivered = { ...emptyDelivered, told, coordinatorNudges };

    return app.delivered;
  }

  const updates = routeWorkerWakes(
    snapshot.coordinators,
    result.coordinatorUpdates,
    result.failedNudges.filter((failed) => failed.role === "worker"),
  ).map((wake) => ({
    session: wake.session,
    workers: wake.updates.map((update) => update.worker.session ?? ""),
    failed: wake.failedNudges.map((failed) => failed.session ?? ""),
  }));

  // Each open coordinator lists the unread threads it sent in
  const unread: ReadonlyArray<CoordinatorUnread> = snapshot.coordinators.map(
    (coordinator) => ({
      coordinator: coordinator.session,
      replies: [...app.threads].flatMap(([threadId, thread]) =>
        thread.replyId !== null && thread.askers.has(coordinator.session)
          ? [{ threadId, subject: null, replyId: thread.replyId }]
          : [],
      ),
    }),
  );

  const replies: Array<Delivered["replies"][number]> = [];
  let handled = app.persisted.handledReplies;

  for (const wake of routeReplies(snapshot.coordinators, tasks, [
    ...unread,
    ...runUnread,
  ])) {
    const fresh = wake.replies.filter(
      (item) => handled[`coordinator:${item.threadId}`] !== item.replyId,
    );

    if (fresh.length === 0) continue;

    const prompt = coordinatorReplyPrompt(fresh);

    replies.push({
      session: wake.session,
      threads: fresh.map((item) => ({
        thread: item.threadId,
        reply: item.replyId,
      })),
      namesRun:
        fresh.some((item) => item.run !== undefined) ===
        (prompt.includes(endedRun.run) &&
          prompt.includes("Don't wake that session")),
    });
    handled = Object.fromEntries([
      ...Object.entries(handled),
      ...fresh.map((item) => [`coordinator:${item.threadId}`, item.replyId]),
    ]);
  }

  app.persisted = {
    working: app.persisted.working,
    serviceUrl: app.persisted.serviceUrl,
    handledReplies: handled,
  };
  app.delivered = { updates, replies, told: [], coordinatorNudges };

  return app.delivered;
};

const watcher = host<App, Op, Delivered, Snap>({
  open: () => ({
    memory: emptyMemory,
    persisted: emptyPersisted,
    now: 100_000,
    openCodeUp: true,
    serviceUrl: "http://127.0.0.1:4100",
    urlCounter: 0,
    clock: coordIds.length,
    replyCounter: 0,
    workers: new Map(workerIds.map((id) => [id, "working"])),
    coords: new Map(
      coordIds.map((id, index) => [
        id,
        {
          working: false,
          outcome: "succeeded",
          updated: index + 1,
          archived: false,
        },
      ]),
    ),
    threads: new Map(
      threadIds.map((id) => [id, { askers: new Set(), replyId: null }]),
    ),
    delivered: emptyDelivered,
    pendingBefore: [],
    failedBefore: [],
    workingBefore: [],
    wasDown: false,
  }),
  act: (app, a) => {
    app.wasDown = !app.openCodeUp;

    switch (a.op) {
      case "setWorker":
        app.workers.set(a.worker, a.state);
        break;

      case "setCoord": {
        const coord = app.coords.get(a.coord);

        if (coord !== undefined) {
          coord.working = a.working;
          coord.outcome = a.outcome;
        }

        break;
      }

      case "archive":
      case "unarchive": {
        const coord = app.coords.get(a.coord);

        if (coord !== undefined) coord.archived = a.op === "archive";

        break;
      }

      case "touch": {
        const coord = app.coords.get(a.coord);

        app.clock += 1;

        if (coord !== undefined) coord.updated = app.clock;

        break;
      }

      case "reply": {
        const thread = app.threads.get(a.thread);

        // Message ids sort by time, so a later reply sorts after an earlier one
        app.replyCounter += 1;

        app.threads.set(a.thread, {
          askers: new Set([...(thread?.askers ?? []), a.asker]),
          replyId: `msg_${String(app.replyCounter).padStart(4, "0")}`,
        });

        break;
      }

      case "runReply": {
        const thread = app.threads.get(a.thread);

        app.replyCounter += 1;

        app.threads.set(a.thread, {
          askers: new Set([...(thread?.askers ?? []), endedRun.session]),
          replyId: `msg_${String(app.replyCounter).padStart(4, "0")}`,
        });

        break;
      }

      case "read": {
        const thread = app.threads.get(a.thread);

        if (thread !== undefined)
          app.threads.set(a.thread, { ...thread, replyId: null });

        break;
      }

      case "serviceDown":
        // OpenCode restarting cuts off every session that was working
        app.openCodeUp = false;

        for (const coord of app.coords.values()) {
          if (coord.working) {
            coord.working = false;
            coord.outcome = "interrupted";
          }
        }

        for (const [id, state] of app.workers) {
          if (state === "working") app.workers.set(id, "idle");
        }

        break;

      case "serviceUp":
        app.openCodeUp = true;

        if (a.newUrl) {
          app.urlCounter += 1;
          app.serviceUrl = `http://127.0.0.1:${4100 + app.urlCounter}`;
        }

        break;

      case "advance":
        app.now += a.ms;
        break;

      case "pass":
        break;
    }

    return runPass(app);
  },
  observe: (app) => ({
    openCodeUp: app.openCodeUp,
    wasDown: app.wasDown,
    coords: [...app.coords].map(([id, coord]) => ({ id, ...coord })),
    threads: [...app.threads].map(([id, thread]) => ({
      id,
      askers: [...thread.askers],
      replyId: thread.replyId,
    })),
    delivered: app.delivered,
    pendingBefore: app.pendingBefore,
    failedBefore: app.failedBefore,
    workingBefore: app.workingBefore,
  }),
});

interface State {
  /** Every (thread, reply) already woken, so none wakes twice. */
  readonly wokenReplies: ReadonlyArray<string>;
}

/** The model's own answer to who a task's wake goes to. */
const expectedOwner = (
  snap: Snap,
  plan: TaskPlan | undefined,
): string | null => {
  const live = snap.coords.filter((coord) => !coord.archived);
  const liveIds = new Set<string>(live.map((coord) => coord.id));

  const newest = live.toSorted((a, b) => b.updated - a.updated)[0]?.id ?? null;

  // Linked oldest first, so the last live one is the newest-linked
  const own = (plan?.coordinators ?? []).filter((id) => liveIds.has(id)).at(-1);

  return own ?? newest;
};

const Handled = Schema.Struct({ thread: Schema.String, reply: Schema.String });

const decodeDelivered = Schema.decodeUnknownOption(
  Schema.Struct({
    replies: Schema.Array(Schema.Struct({ threads: Schema.Array(Handled) })),
    told: Schema.Array(Handled),
  }),
);

const planOfWorker = (worker: string) =>
  plans.find((plan) => plan.worker === worker);

const planOfThread = (thread: string) =>
  plans.find((plan) => plan.thread === thread);

export default test<Op, State, { watcher: typeof watcher }>({
  id: "worker-watch-coordinators",
  maxSteps: 30,
  hosts: { watcher },
  state: () => ({ wokenReplies: [] }),
  choices(w): Choice<Op>[] {
    const snap = w.snapshots.watcher;

    return [
      ...workerIds.flatMap((worker) =>
        (["working", "idle", "blocked", "done", "failed", "gone"] as const).map(
          (state) => choice<Op>({ op: "setWorker", worker, state }),
        ),
      ),
      ...coordIds.flatMap((coord) => [
        choice<Op>({ op: "setCoord", coord, working: true, outcome: null }, 4),
        choice<Op>({
          op: "setCoord",
          coord,
          working: false,
          outcome: "interrupted",
        }),
        choice<Op>({
          op: "setCoord",
          coord,
          working: false,
          outcome: "succeeded",
        }),
        choice<Op>({ op: "archive", coord }),
        choice<Op>({ op: "unarchive", coord }),
        choice<Op>({ op: "touch", coord }, 2),
        ...threadIds.map((thread) =>
          choice<Op>({ op: "reply", thread, asker: coord }),
        ),
      ]),
      ...threadIds.map((thread) => choice<Op>({ op: "read", thread })),
      ...runThreads.map((thread) => choice<Op>({ op: "runReply", thread }, 2)),
      ...(snap?.openCodeUp === false
        ? [
            choice<Op>({ op: "serviceUp", newUrl: false }, 3),
            choice<Op>({ op: "serviceUp", newUrl: true }, 3),
          ]
        : [choice<Op>({ op: "serviceDown" }, 2)]),
      choice<Op>({
        op: "advance",
        ms: Math.max(idlePatienceMillis, nudgeVerifyMillis) + 1,
      }),
      choice<Op>({ op: "pass" }),
    ];
  },
  act(w, a) {
    w.hosts.watcher.send(a);
  },
  reply(w, _sent, reply) {
    const replies = Option.match(decodeDelivered(reply), {
      onNone: () => [],
      onSome: (delivered) =>
        [
          ...delivered.replies.flatMap((wake) => wake.threads),
          ...delivered.told,
        ].map(({ thread, reply: id }) => `${thread}:${id}`),
    });

    for (const key of replies) {
      assert(
        !w.state.wokenReplies.includes(key),
        "reply-wakes-once",
        `woke a coordinator for ${key} twice`,
      );
    }

    w.state = { wokenReplies: [...w.state.wokenReplies, ...replies] };
  },
  check(w) {
    const snap = w.snapshots.watcher;
    const { delivered } = snap;

    const liveIds = new Set<string>(
      snap.coords.filter((coord) => !coord.archived).map((coord) => coord.id),
    );

    // Each coordinator is woken at most once a pass for worker updates, and once for replies
    for (const list of [delivered.updates, delivered.replies]) {
      const sessions = list.map((wake) => wake.session);

      assert(
        new Set(sessions).size === sessions.length,
        "one-wake-per-coordinator",
        `woke a coordinator twice in one pass: ${JSON.stringify(sessions)}`,
      );
    }

    // Every worker update and failed nudge reaches its task's coordinator and no other
    for (const wake of delivered.updates) {
      assert(
        liveIds.has(wake.session),
        "no-wake-to-archived-coordinator",
        `woke ${wake.session}, which isn't open`,
      );

      for (const worker of [...wake.workers, ...wake.failed]) {
        const expected = expectedOwner(snap, planOfWorker(worker));

        assert(
          wake.session === expected,
          "worker-update-reaches-its-coordinator",
          `woke ${wake.session} about ${worker}, which belongs to ${expected}`,
        );
      }
    }

    const reported = delivered.updates.flatMap((wake) => wake.workers);

    assert(
      new Set(reported).size === reported.length,
      "worker-update-sent-once",
      `reported a worker to more than one coordinator: ${JSON.stringify(reported)}`,
    );

    // Every reply reaches its task's coordinator, else the newest open one that sent in it
    for (const wake of delivered.replies) {
      for (const { thread, reply } of wake.threads) {
        const plan = planOfThread(thread);
        const askers = snap.threads.find((one) => one.id === thread)?.askers;

        const liveOwn = (plan?.coordinators ?? [])
          .filter((id) => liveIds.has(id))
          .at(-1);

        const newestAsker = snap.coords
          .filter(
            (coord) => liveIds.has(coord.id) && askers?.includes(coord.id),
          )
          .toSorted((a, b) => b.updated - a.updated)[0]?.id;

        const expected =
          liveOwn ?? newestAsker ?? expectedOwner(snap, undefined);

        assert(
          wake.session === expected,
          "reply-reaches-its-coordinator",
          `woke ${wake.session} for ${thread} reply ${reply}, which belongs to ${expected}`,
        );
      }
    }

    // Every unread reply an open coordinator can see wakes someone the pass it arrives
    if (snap.openCodeUp) {
      for (const thread of snap.threads) {
        if (thread.replyId === null) continue;

        if (!thread.askers.some((asker) => liveIds.has(asker))) continue;

        assert(
          w.state.wokenReplies.includes(`${thread.id}:${thread.replyId}`),
          "reply-wakes-someone",
          `nobody was woken for ${thread.id} reply ${thread.replyId}`,
        );
      }
    }

    // A reply to the ended run goes to a coordinator, never its own session,
    // with a prompt that names the run and says not to wake it
    for (const wake of delivered.replies) {
      assert(
        wake.session !== endedRun.session,
        "ended-run-session-never-woken",
        `woke the ended run's session ${wake.session} for a reply`,
      );
      assert(
        wake.namesRun,
        "run-reply-prompt-names-the-run",
        `the prompt to ${wake.session} doesn't match whether it carries the run's reply`,
      );
    }

    // Every reply to the ended run is handled the pass it arrives: passed
    // to a coordinator, or told that none here can act on it
    if (snap.openCodeUp) {
      for (const thread of snap.threads) {
        if (thread.replyId === null) continue;

        if (!thread.askers.includes(endedRun.session)) continue;

        assert(
          w.state.wokenReplies.includes(`${thread.id}:${thread.replyId}`),
          "run-reply-handled",
          `nobody acted on the ended run's ${thread.id} reply ${thread.replyId}`,
        );
      }
    }

    // A restart nudges only open coordinators, and every one that was working and was cut off
    for (const session of delivered.coordinatorNudges) {
      assert(
        liveIds.has(session),
        "nudge-only-open-coordinators",
        `nudged ${session}, which isn't open`,
      );
    }

    if (snap.openCodeUp && snap.wasDown) {
      for (const coord of snap.coords) {
        const key = sessionKey(coord.id);

        const cutOff =
          !coord.archived &&
          !coord.working &&
          coord.outcome !== "succeeded" &&
          coord.outcome !== "failed" &&
          snap.workingBefore.includes(coord.id) &&
          !snap.pendingBefore.includes(key) &&
          !snap.failedBefore.includes(key);

        if (!cutOff) continue;

        assert(
          delivered.coordinatorNudges.includes(coord.id),
          "restart-nudges-every-working-coordinator",
          `${coord.id} was working before the restart but wasn't nudged (nudged ${JSON.stringify(delivered.coordinatorNudges)})`,
        );
      }
    }
  },
});
