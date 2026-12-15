/** Rules for waking quiet workers, surviving OpenCode restarts, and waking the coordinator on state changes. */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  coordinatorReplyPrompt,
  coordinatorWakePrompt,
  emptyMemory,
  emptyPersisted,
  evaluate,
  failedNudgeMessage,
  formerCoordinators,
  handoverPrompt,
  headlessStateOf,
  idlePatienceMillis,
  nudgeVerifyMillis,
  type ObservedWorker,
  paneKey,
  parseVerdict,
  permissionRequests,
  remoteMachines,
  restartCoordinatorPrompt,
  restartWorkerPrompt,
  routeHandovers,
  sessionKey,
  type Snapshot,
  taskForPane,
  taskForSession,
  unlistedPaneLinks,
} from "./Watch";

const makeTask = (
  overrides: Partial<Domain.Task> & {
    readonly id: string;
    readonly title: string;
  },
): Domain.Task => ({
  state: "working",
  summary: null,
  links: [],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
  ...overrides,
});

const makePaneWorker = (
  overrides: Partial<ObservedWorker> = {},
): ObservedWorker => ({
  key: paneKey(
    overrides.machine ?? null,
    overrides.name ?? overrides.pane ?? "upkeep-1",
  ),
  mode: "pane",
  session: null,
  pane: "w1:p1",
  name: "upkeep-1",
  machine: null,
  title: "Fix widget",
  directory: "/tmp/repo",
  state: "working",
  outcome: null,
  waitingOn: null,
  task: null,
  ...overrides,
});

const makeHeadlessWorker = (
  session: string,
  overrides: Partial<ObservedWorker> = {},
): ObservedWorker => ({
  key: sessionKey(session),
  mode: "headless",
  session,
  pane: null,
  name: null,
  machine: null,
  title: "Headless worker",
  directory: "/tmp/repo",
  state: "working",
  outcome: null,
  waitingOn: null,
  task: null,
  ...overrides,
});

const baseSnapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  openCodeUp: true,
  serviceUrl: "http://127.0.0.1:4100",
  coordinators: [
    {
      session: "ses_coord",
      title: "Coordinator",
      directory: "/home/user",
      working: false,
      outcome: "succeeded",
    },
  ],
  workers: [],
  openCodeSessions: new Map(),
  reachableMachines: new Set([null]),
  turns: [],
  reachableWorkerMachines: new Set(),
  ...overrides,
});

test("a place OpenCode can't read, such as a removed worktree, hides no other place's prompts", async () => {
  const client = HttpClient.make((request, url) => {
    const body =
      url.pathname === "/api/debug/location"
        ? [{ directory: "/gone" }, { directory: "/repo" }]
        : url.searchParams.get("location[directory]") === "/repo"
          ? {
              data: [
                {
                  id: "per_1",
                  sessionID: "ses_1",
                  action: "bash",
                  resources: ["git push"],
                },
              ],
            }
          : null;

    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        body === null
          ? new Response("LocationNotFoundError", { status: 404 })
          : Response.json(body),
      ),
    );
  }).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl("http://opencode.test")),
    HttpClient.filterStatusOk,
  );

  const prompts = await Effect.runPromise(permissionRequests(client));

  expect(prompts.map((prompt) => [prompt.id, prompt.directory])).toEqual([
    ["per_1", "/repo"],
  ]);
});

test("a check-in's verdict is read from its one line, Markdown or not", () => {
  expect(parseVerdict("FINE: Running the tests")).toEqual({
    stuck: false,
    status: "Running the tests",
  });
  expect(
    parseVerdict("Looked at it.\n**STUCK:** Re-running the same failing test"),
  ).toEqual({ stuck: true, status: "Re-running the same failing test" });
  expect(parseVerdict("It seems fine")).toBeNull();
  expect(parseVerdict("STUCK:")).toBeNull();
  expect(parseVerdict(null)).toBeNull();
});

test("pane worker idle on a working task is nudged in place after patience, then cleared when it resumes", () => {
  const task = makeTask({
    id: "tsk_1",
    title: "Ship feature",
    links: [{ kind: "pane", ref: "upkeep-1", machine: null, at: 1 }],
  });

  const idleWorker = makePaneWorker({ state: "idle", task });

  // Pass 1: first seen idle -> starts patience timer, no nudge yet
  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({ workers: [idleWorker] }),
    10_000,
  );

  expect(p1.nudges).toHaveLength(0);
  expect(p1.failedNudges).toHaveLength(0);

  // Pass 2: still idle after patience -> nudged in place in its own pane
  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({ workers: [idleWorker] }),
    10_000 + idlePatienceMillis,
  );

  expect(p2.nudges).toHaveLength(1);
  expect(p2.nudges[0]?.target).toEqual({
    mode: "pane",
    pane: "upkeep-1",
    machine: null,
  });

  // Pass 3: worker became working -> nudge took, cleared with no failure
  const p3 = evaluate(
    p2.memory,
    p2.persisted,
    baseSnapshot({ workers: [makePaneWorker({ state: "working", task })] }),
    10_000 + idlePatienceMillis + 15_000,
  );

  expect(p3.nudges).toHaveLength(0);
  expect(p3.failedNudges).toHaveLength(0);
  expect(p3.memory.pendingNudges.size).toBe(0);
});

test("pane worker idle on a needs-you task is not nudged", () => {
  const task = makeTask({
    id: "tsk_2",
    title: "Waiting on decision",
    state: "needs-you",
  });

  const idleWorker = makePaneWorker({ state: "idle", task });

  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({ workers: [idleWorker] }),
    10_000,
  );

  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({ workers: [idleWorker] }),
    10_000 + idlePatienceMillis + 60_000,
  );

  expect(p2.nudges).toHaveLength(0);
});

test("when a nudge does not take, reports failure once and stops spamming until working again", () => {
  const task = makeTask({ id: "tsk_3", title: "Stuck task" });
  const idleWorker = makePaneWorker({ state: "idle", task });

  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({ workers: [idleWorker] }),
    0,
  );

  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({ workers: [idleWorker] }),
    idlePatienceMillis,
  );

  expect(p2.nudges).toHaveLength(1);

  // Still idle past verify window -> nudge failed
  const p3 = evaluate(
    p2.memory,
    p2.persisted,
    baseSnapshot({ workers: [idleWorker] }),
    idlePatienceMillis + nudgeVerifyMillis,
  );

  expect(p3.failedNudges).toHaveLength(1);
  expect(p3.failedNudges[0]?.reason).toBe("still idle after nudging");
  expect(p3.nudges).toHaveLength(0);

  // Subsequent idle passes do not nudge or report again
  const p4 = evaluate(
    p3.memory,
    p3.persisted,
    baseSnapshot({ workers: [idleWorker] }),
    idlePatienceMillis + nudgeVerifyMillis + 60_000,
  );

  expect(p4.nudges).toHaveLength(0);
  expect(p4.failedNudges).toHaveLength(0);
});

test("survives OpenCode restart and nudges every previously working session in place, including the coordinator", () => {
  const worker = makeHeadlessWorker("ses_worker_1", { state: "working" });

  // Pass 1: coordinator and headless worker are both actively working
  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({
      coordinators: [
        {
          session: "ses_coord",
          title: "Coordinator",
          directory: "/home/user",
          working: true,
          outcome: null,
        },
      ],
      workers: [worker],
      openCodeSessions: new Map([
        ["ses_coord", { active: true, outcome: null }],
        ["ses_worker_1", { active: true, outcome: null }],
      ]),
    }),
    10_000,
  );

  expect(p1.persisted.working.map((s) => s.session).toSorted()).toEqual([
    "ses_coord",
    "ses_worker_1",
  ]);

  // Pass 2: OpenCode goes down for a restart -> persisted working list stays intact
  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({
      openCodeUp: false,
      serviceUrl: null,
      coordinators: [],
      workers: [],
      openCodeSessions: new Map(),
    }),
    25_000,
  );

  expect(p2.persisted.working).toHaveLength(2);
  expect(p2.memory.serviceWasDown).toBe(true);
  expect(p2.nudges).toHaveLength(0);

  // Pass 3: OpenCode is back, both sessions are now idle -> both nudged in place
  const p3 = evaluate(
    p2.memory,
    p2.persisted,
    baseSnapshot({
      openCodeUp: true,
      serviceUrl: "http://127.0.0.1:4101",
      coordinators: [
        {
          session: "ses_coord",
          title: "Coordinator",
          directory: "/home/user",
          working: false,
          outcome: "interrupted",
        },
      ],
      workers: [
        makeHeadlessWorker("ses_worker_1", {
          state: "idle",
          outcome: "interrupted",
        }),
      ],
      openCodeSessions: new Map([
        ["ses_coord", { active: false, outcome: "interrupted" }],
        ["ses_worker_1", { active: false, outcome: "interrupted" }],
      ]),
    }),
    40_000,
  );

  expect(p3.nudges).toHaveLength(2);

  const coordNudge = p3.nudges.find((n) => n.role === "coordinator");
  const workerNudge = p3.nudges.find((n) => n.role === "worker");

  expect(coordNudge?.target).toEqual({
    mode: "headless",
    session: "ses_coord",
  });
  expect(coordNudge?.prompt).toBe(restartCoordinatorPrompt);
  expect(workerNudge?.target).toEqual({
    mode: "headless",
    session: "ses_worker_1",
  });
  expect(workerNudge?.prompt).toBe(restartWorkerPrompt);
});

test("coordinator finishing its turn cleanly without a restart is not nudged", () => {
  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({
      coordinators: [
        {
          session: "ses_coord",
          title: "Coordinator",
          directory: "/home/user",
          working: true,
          outcome: null,
        },
      ],
      openCodeSessions: new Map([
        ["ses_coord", { active: true, outcome: null }],
      ]),
    }),
    10_000,
  );

  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({
      coordinators: [
        {
          session: "ses_coord",
          title: "Coordinator",
          directory: "/home/user",
          working: false,
          outcome: "succeeded",
        },
      ],
      openCodeSessions: new Map([
        ["ses_coord", { active: false, outcome: "succeeded" }],
      ]),
    }),
    25_000,
  );

  expect(p2.nudges).toHaveLength(0);
  expect(p2.persisted.working).toHaveLength(0);
});

test("wakes coordinator only on worker state transitions to blocked, done, failed or gone", () => {
  const task = makeTask({ id: "tsk_4", title: "Review PR" });
  const wPane = makePaneWorker({ state: "working", task });
  const wHeadless = makeHeadlessWorker("ses_w2", { state: "working", task });

  const alreadyDone = makePaneWorker({
    name: "upkeep-old",
    pane: "w9:p1",
    state: "done",
  });

  // Pass 1: seeds baseline without waking coordinator for already-done workers
  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({ workers: [wPane, wHeadless, alreadyDone] }),
    10_000,
  );

  expect(p1.coordinatorUpdates).toHaveLength(0);

  // Pass 2: unchanged -> does nothing
  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({ workers: [wPane, wHeadless, alreadyDone] }),
    25_000,
  );

  expect(p2.coordinatorUpdates).toHaveLength(0);

  // Pass 3: pane becomes blocked, headless fails -> wakes coordinator for both
  const p3 = evaluate(
    p2.memory,
    p2.persisted,
    baseSnapshot({
      workers: [
        makePaneWorker({ state: "blocked", task }),
        makeHeadlessWorker("ses_w2", {
          state: "failed",
          outcome: "failed",
          task,
        }),
        alreadyDone,
      ],
    }),
    40_000,
  );

  expect(p3.coordinatorUpdates).toHaveLength(2);
  expect(p3.coordinatorUpdates.map((u) => u.to).toSorted()).toEqual([
    "blocked",
    "failed",
  ]);

  // Pass 4: pane worker vanishes while Herdr is reachable -> wakes coordinator with gone
  const p4 = evaluate(
    p3.memory,
    p3.persisted,
    baseSnapshot({
      workers: [
        makeHeadlessWorker("ses_w2", {
          state: "failed",
          outcome: "failed",
          task,
        }),
        alreadyDone,
      ],
      reachableMachines: new Set([null]),
    }),
    55_000,
  );

  expect(p4.coordinatorUpdates).toHaveLength(1);
  expect(p4.coordinatorUpdates[0]?.to).toBe("gone");
});

test("unreachable Herdr machine does not falsely report its workers as gone", () => {
  const remoteWorker = makePaneWorker({
    machine: "laptop",
    name: "upkeep-remote",
    state: "working",
  });

  const p1 = evaluate(
    emptyMemory,
    emptyPersisted,
    baseSnapshot({
      workers: [remoteWorker],
      reachableMachines: new Set([null, "laptop"]),
    }),
    10_000,
  );

  const p2 = evaluate(
    p1.memory,
    p1.persisted,
    baseSnapshot({
      workers: [],
      reachableMachines: new Set([null]),
    }),
    25_000,
  );

  expect(p2.coordinatorUpdates).toHaveLength(0);
  expect(p2.memory.lastWorkers.has(remoteWorker.key)).toBe(true);
});

test("classifies headless states and builds prompts and notices cleanly", () => {
  expect(
    headlessStateOf({
      archived: true,
      active: false,
      waiting: false,
      outcome: null,
    }),
  ).toBe("gone");
  expect(
    headlessStateOf({
      archived: false,
      active: true,
      waiting: true,
      outcome: null,
    }),
  ).toBe("blocked");
  expect(
    headlessStateOf({
      archived: false,
      active: true,
      waiting: false,
      outcome: null,
    }),
  ).toBe("working");
  expect(
    headlessStateOf({
      archived: false,
      active: false,
      waiting: false,
      outcome: "failed",
    }),
  ).toBe("failed");
  expect(
    headlessStateOf({
      archived: false,
      active: false,
      waiting: false,
      outcome: "succeeded",
    }),
  ).toBe("done");
  expect(
    headlessStateOf({
      archived: false,
      active: false,
      waiting: false,
      outcome: "interrupted",
    }),
  ).toBe("idle");

  const task = makeTask({
    id: "tsk_9",
    title: "Refactor API",
    links: [
      { kind: "session", ref: "ses_9", machine: null, at: 1 },
      { kind: "pane", ref: "upkeep-9", machine: "desktop", at: 1 },
    ],
  });

  expect(remoteMachines([task])).toEqual(["desktop"]);
  expect(taskForSession([task], "ses_9")?.id).toBe("tsk_9");
  expect(
    taskForPane([task], {
      pane: "w2:p1",
      name: "upkeep-9",
      kind: "opencode",
      machine: "desktop",
      session: null,
      directory: "/tmp",
      title: null,
      state: "working",
      worktree: null,
    })?.id,
  ).toBe("tsk_9");

  const wake = coordinatorWakePrompt(
    [
      {
        worker: makePaneWorker({ state: "done", task }),
        from: "working",
        to: "done",
      },
    ],
    [],
  );

  expect(wake).toContain(
    "Fix widget (upkeep-1): done (task tsk_9: Refactor API)",
  );

  const reply = coordinatorReplyPrompt([
    { threadId: "msg_1", subject: "Design check" },
  ]);

  expect(reply).toContain("msg_1 (Design check)");

  const notice = failedNudgeMessage({
    key: "session:ses_9",
    role: "worker",
    label: "Refactor API (ses_9)",
    session: "ses_9",
    directory: "/tmp/repo",
    task,
    reason: "still idle after nudging",
  });

  expect(notice).toContain("Worker didn't wake:");
  expect(notice).toContain("session `ses_9`");
});

test("a worker taken on by another coordinator tells the old one which has it, once", () => {
  const coordinators = ["ses_a", "ses_b"].map((session) => ({
    session,
    title: session,
    directory: "/home",
    working: false,
    outcome: "succeeded" as const,
  }));

  const link = (ref: string, at: number) => ({
    kind: "session" as const,
    ref,
    machine: null,
    at,
  });

  const before = makeTask({
    id: "tsk_a",
    title: "Old",
    links: [link("ses_a", 1), link("ses_taken", 2)],
  });

  const after = makeTask({
    id: "tsk_b",
    title: "New",
    links: [link("ses_b", 5), link("ses_taken", 5)],
  });

  const pass = (task: Domain.Task, memory: typeof emptyMemory) =>
    evaluate(
      memory,
      emptyPersisted,
      baseSnapshot({
        coordinators,
        workers: [makeHeadlessWorker("ses_taken", { state: "working", task })],
      }),
      1_000,
    );

  const seeded = pass(before, emptyMemory);

  expect(seeded.handovers).toEqual([]);

  const moved = pass(after, seeded.memory);

  expect(moved.handovers.map((each) => [each.from, each.to])).toEqual([
    ["ses_a", "ses_b"],
  ]);
  expect(handoverPrompt(moved.handovers)).toContain(
    "is now followed by coordinator ses_b on task tsk_b: New",
  );
  expect(routeHandovers(moved.handovers).map((each) => each.session)).toEqual([
    "ses_a",
  ]);

  expect(pass(after, moved.memory).handovers).toEqual([]);
});

test("replies in a thread only an archived coordinator sent in are read for the open ones", () => {
  const open = [
    {
      session: "ses_b",
      title: "B",
      directory: null,
      working: false,
      outcome: null,
    },
  ];

  const task = makeTask({
    id: "tsk_1",
    title: "Task",
    links: [
      { kind: "session", ref: "ses_a", machine: null, at: 1 },
      { kind: "session", ref: "ses_b", machine: null, at: 2 },
      { kind: "session", ref: "ses_worker", machine: null, at: 3 },
      { kind: "session", ref: "ses_far", machine: "desktop", at: 4 },
    ],
  });

  expect(formerCoordinators([task], open, new Set(["ses_worker"]))).toEqual([
    "ses_a",
  ]);
  expect(formerCoordinators([task], [], new Set())).toEqual([]);
});

test("panes linked to open tasks but not listed are asked for by their links", () => {
  const task = makeTask({
    id: "tsk_1",
    title: "Task",
    links: [
      { kind: "pane", ref: "w1:p2", machine: null, at: 1 },
      { kind: "pane", ref: "upkeep-3", machine: null, at: 1 },
      { kind: "pane", ref: "w2:p1", machine: "desktop", at: 1 },
    ],
  });

  const listed = [
    {
      pane: "w1:p3",
      name: "upkeep-3",
      kind: "pi" as const,
      machine: null,
      session: null,
      directory: null,
      title: null,
      state: "working" as const,
      worktree: null,
    },
  ];

  expect(unlistedPaneLinks([task], null, listed)).toEqual([
    { pane: "w1:p2", machine: null },
  ]);
  expect(unlistedPaneLinks([task], "desktop", [])).toEqual([
    { pane: "w2:p1", machine: "desktop" },
  ]);
});
