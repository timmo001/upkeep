/**
 * A Tear browser system test of the built Upkeep dashboard (`<upkeep-app>`) in
 * headless Chromium under `@anomaly/tear-browser`, with Tear's `api` stand-in
 * service answering HTTP and SSE endpoints deterministically in band.
 *
 * Covers:
 * - Streaming chat deltas and local part promotion without triggering full
 *   `GET /api/chat` reloads or dropping earlier turns.
 * - Opening a coordinator task sheet, jumping into its linked worker in chat,
 *   and switching sessions through the Sessions & subagents tree (with workers
 *   nested under their coordinator).
 * - Opening a Plannotator Inbox thread sheet, picking an answer choice, and
 *   preserving the unsent draft pick across live `InboxChange` SSE refreshes.
 * - Opening, deduplicating and closing in-app link tabs.
 * - A running tool opening its group and row by default with a square
 *   spinner, manual toggles winning, and folding again once it completes.
 * - The rail's Upkeep status block listing every row, Shepherd at 0 included,
 *   while another row has a count.
 * - The current session's details docked at the foot of the wide rail and
 *   following the session, with "Session details" out of the session menu,
 *   and back in the menu with no block on a narrow viewport; "All details"
 *   and the menu item both opening the full sheet.
 * - Capture opening from the app bar menu over the chat and over another page,
 *   filing one capture per submit, with no Capture button in the chat header.
 * - The app bar showing no version text, and its version button opening a
 *   drawer with the running version and Upkeep's commits, the running one
 *   marked and a newer one not live yet.
 * - Loading in parts: the first load draws the frame (chat bar, transcript,
 *   composer, rail) at once with skeletons shaped like the transcript and the
 *   rail's tasks until each answers, never one generic card; switching
 *   sessions keeps the same chat and rail drawn and shows only the transcript
 *   skeleton, and none for a session already read in this tab.
 * - Chat autoscroll staying pinned to the bottom across streaming text and
 *   tool expand/collapse transitions, detaching only on genuine upward user
 *   scroll, and never showing "Jump to latest" when at the bottom or when the
 *   transcript fits in the viewport.
 */
import {
  assert,
  choice,
  expect,
  reply,
  test,
  type Choice,
  type OpenCall,
  type ReplyPart,
} from "@anomaly/tear/mbt";
import { browser } from "@anomaly/tear-browser";
import { Api, type Domain } from "@upkeep/api";
import { Match, Option, Schema } from "effect";

type UiAction =
  | { kind: "openTask" }
  | { kind: "expandTaskWorkers" }
  | { kind: "openWorkerFromTask" }
  | { kind: "openSwitcher" }
  | { kind: "pickSession"; session: "ses_coord" | "ses_worker" | "ses_desktop" }
  | { kind: "sendDesktopMessage" }
  | { kind: "openInboxThread" }
  | { kind: "pickInboxChoice"; label: "Local" | "Server" }
  | { kind: "openLink"; id: "link-issue" | "link-pr" | "link-inbox" }
  | { kind: "closeLinkTab"; label: string }
  | { kind: "toggleToolGroup" }
  | { kind: "toggleToolRow" }
  | { kind: "resize"; narrow: boolean }
  | { kind: "openAllDetails" }
  | { kind: "pickMenuDetails" }
  | { kind: "openCaptureFromMenu"; from: "chat" | "jobs" }
  | { kind: "submitCapture" }
  | { kind: "goChat" }
  | { kind: "openVersion" }
  | { kind: "scrollUp" }
  | { kind: "scrollToBottom" }
  | { kind: "clickJumpToLatest" }
  | { kind: "closeSheet" };

const wideViewport = { width: 1280, height: 800 };
const narrowViewport = { width: 800, height: 800 };

type Action =
  | { readonly ui: UiAction }
  | { readonly api: { readonly call: string; readonly part: ReplyPart } };

const apiAction = (call: string, part: ReplyPart): Action => ({
  api: { call, part },
});

interface SessionTreeNode {
  readonly value: string;
  readonly label?: string;
  readonly description?: string;
  readonly group?: string;
  readonly chip?: string;
  readonly disabled?: boolean;
  readonly children?: ReadonlyArray<SessionTreeNode>;
}

const SessionTreeNodeSchema: Schema.Codec<SessionTreeNode> = Schema.Struct({
  value: Schema.String,
  label: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  chip: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  children: Schema.optionalKey(
    Schema.Array(Schema.suspend(() => SessionTreeNodeSchema)),
  ),
});

const SnapSchema = Schema.Struct({
  pageErrors: Schema.Array(Schema.String),
  composerVisible: Schema.Boolean,
  switcherText: Schema.String,
  metaGap: Schema.NullOr(Schema.Number),
  switcherOpen: Schema.Boolean,
  sessionTree: Schema.Array(SessionTreeNodeSchema),
  assistantTexts: Schema.Array(Schema.String),
  taskLinkVisible: Schema.Boolean,
  taskSheetOpen: Schema.Boolean,
  taskFoldVisible: Schema.Boolean,
  workerOpenButtonVisible: Schema.Boolean,
  inboxThreadLinkVisible: Schema.Boolean,
  inboxSheetOpen: Schema.Boolean,
  inboxCheckedChoice: Schema.NullOr(Schema.String),
  linkTabs: Schema.Array(Schema.String),
  linkThreadText: Schema.NullOr(Schema.String),
  toolGroupPresent: Schema.Boolean,
  toolGroupOpen: Schema.Boolean,
  toolRowPresent: Schema.Boolean,
  toolRowOpen: Schema.Boolean,
  toolDetailVisible: Schema.Boolean,
  captureSheetOpen: Schema.Boolean,
  captureHeaderButton: Schema.Boolean,
  onJobsPage: Schema.Boolean,
  toolSpinner: Schema.NullOr(
    Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  ),
  statusRows: Schema.Array(
    Schema.Struct({ label: Schema.String, text: Schema.String }),
  ),
  headerTitle: Schema.String,
  railSessionTitle: Schema.NullOr(Schema.String),
  menuItems: Schema.Array(Schema.Struct({ label: Schema.String })),
  detailsSheetOpen: Schema.Boolean,
  detailsSheetHeading: Schema.NullOr(Schema.String),
  railMachine: Schema.NullOr(Schema.String),
  detailsMachine: Schema.NullOr(Schema.String),
  workerSubs: Schema.Array(Schema.String),
  taskWorkerPill: Schema.NullOr(Schema.String),
  taskSections: Schema.Array(
    Schema.Struct({
      heading: Schema.String,
      rows: Schema.Array(Schema.String),
    }),
  ),
  brandText: Schema.String,
  versionButton: Schema.Boolean,
  versionSheetOpen: Schema.Boolean,
  versionShown: Schema.NullOr(Schema.String),
  commitRows: Schema.Array(
    Schema.Struct({ sha: Schema.String, place: Schema.String }),
  ),
  chatPresent: Schema.Boolean,
  chatBarVisible: Schema.Boolean,
  railVisible: Schema.Boolean,
  transcriptSkeleton: Schema.Boolean,
  railTaskSkeleton: Schema.Boolean,
  genericSkeletons: Schema.Number,
  chatsSeen: Schema.Number,
  railsSeen: Schema.Number,
  logScrollTop: Schema.Number,
  logScrollHeight: Schema.Number,
  logClientHeight: Schema.Number,
  jumpToLatestVisible: Schema.Boolean,
});

type Snap = typeof SnapSchema.Type;

const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

/** The session actions menu offers "Session details". */
const hasDetailsItem = (snap: Snap) =>
  snap.menuItems.some((item) => item.label === "Session details");

interface Ref {
  readonly startedSse: ReadonlyArray<string>;
  readonly chatGetCount: number;
  readonly chatGetCountAtStreamStart: number | null;
  readonly streamStep: number;
  readonly streamPromoted: boolean;
  readonly activeSession: "ses_coord" | "ses_worker" | "ses_desktop";
  readonly desktopMessageMachine: string | null;
  readonly pickedInboxChoice: string | null;
  readonly openLinks: ReadonlyArray<string>;
  readonly inboxRefreshed: boolean;
  readonly groupPin: boolean | null;
  readonly rowPin: boolean | null;
  readonly toolPinsStale: boolean;
  /** The viewport is narrow, so the side panel is a drawer. */
  readonly narrow: boolean;
  /** "All details" or the menu's "Session details" opened the sheet. */
  readonly detailsOpened: boolean;
  readonly captureSubmits: number;
  readonly captureRequests: number;
  readonly captureOpens: number;
  /** The version button opened its drawer, and nothing has closed it. */
  readonly versionOpened: boolean;
  /** The viewport has changed size, which draws the rail afresh in its new place. */
  readonly resized: boolean;
  /** Another page has been opened, so coming back draws a new chat and rail. */
  readonly leftChat: boolean;
  /** Replies sent to `GET /api/tasks`; the rail shows task skeletons before any. */
  readonly tasksReplies: number;
  /** Sessions whose chat this tab has read, so switching back shows them at once. */
  readonly openedSessions: ReadonlyArray<string>;
  /** Whether the person has switched sessions yet. */
  readonly switched: boolean;
  /** Whether `GET /api/shepherd` has answered, so its rail count is known. */
  readonly shepherdAnswered: boolean;
  readonly userScrolledUp: boolean;
}

const emptyContext: Api.SessionContext = {
  usedTokens: null,
  inputTokens: null,
  windowTokens: null,
  inputLimitTokens: null,
  percent: null,
  inputPercent: null,
  pressurePercent: null,
  limitingBudget: null,
  pressure: "unknown",
  reason: null,
};

const coordSummary: Api.ChatSessionSummary = {
  id: "ses_coord",
  machine: "station",
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: "Coordinator: auth",
  agent: "coordinator",
  directory: "/repo",
  branch: "main",
  projectID: "proj_1",
  project: "upkeep",
  state: "idle",
  stateSince: 1000,
  working: false,
  archived: false,
  isCoordinator: true,
  modelName: "Gemini 4 Neon",
  createdAt: 1000,
  updatedAt: 3000,
  costUsd: null,
  messageCount: 1,
  context: {
    usedTokens: null,
    inputTokens: null,
    windowTokens: null,
    inputLimitTokens: null,
    percent: 28,
    inputPercent: null,
    pressurePercent: 28,
    limitingBudget: null,
    pressure: "below-threshold",
    reason: null,
  },
};

const workerSummary: Api.ChatSessionSummary = {
  id: "ses_worker",
  machine: "station",
  parentID: null,
  workerOf: "ses_coord",
  taskId: "01TASK00000000000000000001",
  taskTitle: "Fix login flow",
  title: "Worker: fix auth",
  agent: "general",
  directory: "/repo/worktree",
  branch: "fix/auth",
  projectID: "proj_1",
  project: "upkeep",
  state: "idle",
  stateSince: 1500,
  working: false,
  archived: false,
  isCoordinator: false,
  modelName: null,
  createdAt: 1500,
  updatedAt: 2000,
  costUsd: null,
  messageCount: 1,
  context: emptyContext,
};

const taskFixture: Domain.Task = {
  id: "01TASK00000000000000000001",
  title: "Fix login flow",
  state: "working",
  summary: "Investigating auth regression",
  links: [
    { kind: "session", ref: "ses_coord", machine: null, at: 1000 },
    { kind: "session", ref: "ses_worker", machine: null, at: 1500 },
  ],
  createdAt: 1000,
  updatedAt: 2000,
  endedAt: null,
};

const taskSessionsFixture: ReadonlyArray<Api.TaskSession> = [
  {
    id: "ses_coord",
    machine: "station",
    title: "Coordinator: auth",
    agent: "coordinator",
    model: null,
    modelName: null,
    parentID: null,
    directory: "/repo",
    project: "upkeep",
    branch: "main",
    // Running, so a count that took its link for a worker's would say 2
    state: "running",
    stateSince: 1000,
    createdAt: 1000,
    startedAt: 1000,
    endedAt: null,
    updatedAt: 3000,
    costUsd: null,
    messageCount: 1,
    context: emptyContext,
  },
  {
    id: "ses_worker",
    machine: "station",
    title: "Worker: fix auth",
    agent: "general",
    model: null,
    modelName: null,
    parentID: null,
    directory: "/repo/worktree",
    project: "upkeep",
    branch: "fix/auth",
    state: "running",
    stateSince: 1500,
    createdAt: 1500,
    startedAt: 1500,
    endedAt: null,
    updatedAt: 2000,
    costUsd: null,
    messageCount: 1,
    context: emptyContext,
  },
];

const pairingFixture: Api.InboxPairing = {
  id: "ibx_1",
  name: "station",
  door: null,
  local: true,
  device: "dev_1",
  createdAt: 1000,
  state: "online",
  window: null,
};

/** The tab label of the Inbox thread link the page offers. */
const inboxLinkLabel = "Inbox msg_01";

const inboxThreadsFixture: Api.InboxThreads = {
  sections: [
    {
      id: "waiting",
      label: "Waiting on you",
      threads: [
        {
          id: "msg_01",
          subject: "Sync conflict",
          project: "upkeep",
          section: "waiting",
          unread: true,
          waitingOnYou: true,
          preview: "Where should the losing edit go?",
          lastAt: 2000,
        },
      ],
    },
  ],
};

const inboxThreadDetailFixture = {
  row: { unread: true, waiting_on_person: true, section: "waiting" },
  thread: {
    thread_id: "msg_01",
    subject: "Sync conflict",
    thread_name: "Sync conflict",
    project: { id: "proj_1", name: "upkeep" },
    messages: [
      {
        id: "msg_01",
        thread_id: "msg_01",
        author: { kind: "agent", name: "opencode" },
        subject: "Sync conflict",
        body: "Pick where losing edits should go.",
        created_at: "2026-12-14T10:00:00Z",
        seq: 1,
        questions: [
          {
            key: "q-1",
            kind: "single",
            prompt: "Where should the losing edit go?",
            state: "open",
            revision: 1,
            message_id: "msg_01",
            choices: [
              { label: "Local", description: "Purged after 30 days" },
              { label: "Server", description: "Needs retention policy" },
            ],
          },
        ],
      },
    ],
  },
};

/** A waiting proposal, so the rail has a counted row while Shepherd's is 0. */
const proposalFixture: Domain.Proposal = {
  id: "prop_1",
  repo: "timmo001/upkeep",
  source: null,
  title: "Adopt the new lint preset",
  why: "Keeps rules in step",
  how: "Swap the preset",
  tradeOffs: null,
  patch: null,
  base: null,
  mode: "write-up",
  state: "waiting",
  until: null,
  note: null,
  commit: null,
  session: null,
  at: 1000,
};

/** The server's build, from the middle one of `commitsFixture`'s commits. */
const runningVersion = "0.0.0.r900.gbbbbbbb-1";

const commitFixture = (
  sha: string,
  at: number,
  title: string,
): Domain.TimelineGroup => {
  const id = `commit:timmo001/upkeep@${sha}`;

  return {
    key: id,
    subject: null,
    lastAt: at,
    more: 0,
    items: [
      {
        id,
        kind: "commit",
        action: "committed",
        repo: "timmo001/upkeep",
        actor: "someone",
        at,
        title,
        url: `https://github.com/timmo001/upkeep/commit/${sha}`,
        subject: null,
      },
    ],
  };
};

/** Upkeep's latest commits: one not live yet, the running one, an older one. */
const commitsFixture: Domain.Timeline = {
  groups: [
    commitFixture("c".repeat(40), 3000, "Newest, on its way"),
    commitFixture("b".repeat(40), 2000, "The running build"),
    commitFixture("a".repeat(40), 1000, "Already live"),
  ],
  next: null,
};

/** How each commit in the drawer should be marked, by its SHA. */
const expectedPlaces = new Map([
  ["c".repeat(40), "pending"],
  ["b".repeat(40), "running"],
  ["a".repeat(40), "live"],
]);

/** The rail's status rows, in their fixed order, every one always shown. */
const statusRowLabels = [
  "Attention",
  "Shepherd",
  "Skills",
  "Proposals",
  "Releases",
  "Runs",
  "Jobs",
];

const coordinatorHistory: ReadonlyArray<Api.ChatMessage> = [
  ...Array.from({ length: 12 }, (_, index): Api.ChatMessage => ({
    id: `m_c_hist_${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    time: 1000 + index * 50,
    parts: [
      {
        kind: "text",
        id: `m_c_hist_${index}:0`,
        text:
          index % 2 === 0
            ? `Earlier turn ${index + 1}: check repository status and queued jobs.`
            : `Earlier reply ${index + 1}: all repositories are clean and workers are idle.\n\nNo pending failures or stale pull requests found.`,
      },
    ],
  })),
  {
    id: "m_c1",
    role: "assistant",
    time: 2000,
    parts: [
      {
        kind: "text",
        id: "m_c1:0",
        text: "Coordinator ready",
      },
    ],
  },
];

const desktopSummary: Api.ChatSessionSummary = {
  id: "ses_desktop",
  machine: "desktop",
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: "Desktop: build",
  agent: "build",
  directory: "/home/dev/frontend",
  branch: "main",
  projectID: "proj_2",
  project: "frontend",
  state: "idle",
  stateSince: 1800,
  working: false,
  archived: false,
  isCoordinator: false,
  modelName: null,
  createdAt: 1800,
  updatedAt: 2500,
  costUsd: null,
  messageCount: 1,
  context: emptyContext,
};

const laptopOffline: Api.ChatMachineState = {
  machine: "laptop",
  online: false,
  error: "laptop is offline: its worker isn't connected to the server",
};

const workersFixture: ReadonlyArray<Domain.WorkerAgents> = [
  {
    worker: "station",
    decisions: null,
    agents: [],
    launch: true,
    resume: true,
    review: false,
    catchUp: null,
    inbox: null,
    at: Date.now(),
  },
  {
    worker: "desktop",
    decisions: null,
    agents: [],
    launch: true,
    resume: true,
    review: false,
    catchUp: null,
    inbox: null,
    at: Date.now(),
  },
  {
    worker: "laptop",
    decisions: null,
    agents: [],
    launch: false,
    resume: false,
    review: false,
    catchUp: null,
    inbox: null,
    at: 0,
  },
];

const chatFixtureFor = (sessionId: string | null): Api.Chat => {
  const isWorker = sessionId === "ses_worker";
  const isDesktop = sessionId === "ses_desktop";

  const summary = isDesktop
    ? desktopSummary
    : isWorker
      ? workerSummary
      : coordSummary;

  return {
    session: summary,
    working: false,
    messages: isDesktop
      ? [
          {
            id: "m_d1",
            role: "assistant",
            time: 2000,
            parts: [
              {
                kind: "text",
                id: "m_d1:0",
                text: "Desktop session ready",
              },
            ],
          },
        ]
      : isWorker
        ? [
            {
              id: "m_w1",
              role: "assistant",
              time: 2000,
              parts: [
                {
                  kind: "text",
                  id: "m_w1:0",
                  text: "Worker auth check",
                },
              ],
            },
          ]
        : coordinatorHistory,
    sessions: [coordSummary, workerSummary],
    projects: [{ id: "proj_1", name: "upkeep", directory: "/repo" }],
  };
};

const isSsePath = (pathname: string): boolean =>
  pathname === "/api/chat/events" ||
  pathname === "/api/inbox/events" ||
  pathname === "/api/status/changes";

const answerOneShot = (
  call: OpenCall,
  activeSession: "ses_coord" | "ses_worker" | "ses_desktop",
): ReplyPart => {
  const url = new URL(call.path, "http://api.tear.localhost");
  const { pathname, searchParams } = url;

  if (pathname === "/api/tasks/capture" && call.method === "POST")
    return reply.json(200, { task: taskFixture, sessionId: activeSession });

  if (pathname === "/api/version")
    return reply.json(200, { version: runningVersion, since: 1000 });

  if (pathname === "/api/timeline") return reply.json(200, commitsFixture);

  if (pathname === "/api/theme") return reply.json(200, { theme: null });

  if (pathname === "/api/status")
    return reply.json(200, {
      health: "ok",
      needs: [],
      parked: [],
      workers: 1,
    });

  if (pathname === "/api/jobs") return reply.json(200, []);

  if (pathname === "/api/jobs/agents") return reply.json(200, workersFixture);

  if (pathname === "/api/jobs/here") return reply.json(200, { worker: null });

  if (pathname === "/api/runs") return reply.json(200, []);

  if (pathname === "/api/repos") return reply.json(200, []);

  if (pathname === "/api/attention")
    return reply.json(200, {
      items: [],
      comments: [],
      rules: [],
      changes: [],
      releases: [],
      since: null,
      collectedAt: null,
      refreshAt: null,
      workTime: true,
      staleDays: 14,
    });

  if (pathname === "/api/skills")
    return reply.json(200, { snapshot: null, changes: [] });

  if (pathname === "/api/proposals") return reply.json(200, [proposalFixture]);

  if (pathname === "/api/releases") return reply.json(200, { repos: [] });

  if (pathname === "/api/shepherd")
    return reply.json(200, { prs: [], repos: [] });

  if (pathname === "/api/tasks") return reply.json(200, [taskFixture]);

  if (pathname === "/api/tasks/sessions")
    return reply.json(200, taskSessionsFixture);

  if (pathname.startsWith("/api/tasks/")) return reply.json(200, taskFixture);

  if (pathname === "/api/chat" && call.method === "GET")
    return reply.json(200, chatFixtureFor(searchParams.get("session")));

  if (pathname === "/api/chat/sessions") {
    const machine = searchParams.get("machine");

    if (machine === "station")
      return reply.json(200, {
        sessions: [coordSummary, workerSummary],
        machines: [{ machine: "station", online: true, error: null }],
      });

    if (machine === "desktop")
      return reply.json(200, {
        sessions: [desktopSummary],
        machines: [{ machine: "desktop", online: true, error: null }],
      });

    if (machine === "laptop")
      return reply.json(200, {
        sessions: [],
        machines: [laptopOffline],
      });

    return reply.json(200, {
      sessions: [coordSummary, desktopSummary, workerSummary],
      machines: [
        { machine: "station", online: true, error: null },
        { machine: "desktop", online: true, error: null },
        laptopOffline,
      ],
    });
  }

  if (pathname === "/api/chat/models") return reply.json(200, []);

  if (pathname === "/api/chat/messages")
    return {
      kind: "respond",
      text: "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    };

  if (pathname === "/api/inbox/pairings")
    return reply.json(200, [pairingFixture]);

  if (pathname === "/api/inbox/pairings/ibx_1/threads")
    return reply.json(200, inboxThreadsFixture);

  if (pathname === "/api/inbox/pairings/ibx_1/threads/msg_01")
    return reply.json(200, inboxThreadDetailFixture);

  if (pathname.startsWith("/api/inbox/")) return reply.json(200, { ok: true });

  if (pathname === "/api/links/framing")
    return reply.json(200, { frameable: false });

  return reply.json(200, {});
};

const hasNestedChild = (
  nodes: ReadonlyArray<SessionTreeNode>,
  parentId: string,
  childId: string,
): boolean => {
  const find = (
    items: ReadonlyArray<SessionTreeNode>,
    id: string,
  ): SessionTreeNode | undefined => {
    for (const item of items) {
      if (item.value === id) return item;

      if (item.children !== undefined) {
        const nested = find(item.children, id);

        if (nested !== undefined) return nested;
      }
    }

    return undefined;
  };

  const parent = find(nodes, parentId);

  if (parent === undefined || parent.children === undefined) return false;

  return find(parent.children, childId) !== undefined;
};

const longToolSummary = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 station ${"systemctl --user status upkeep-server ".repeat(8)}`;

/** Indices of `streamEvents` where tools are running (including growing input). */
const toolRunningStep = 5;
const toolInputGrownStep = 6;
const tool2RunningStep = 8;

const multilineToolInput = JSON.stringify(
  {
    code: Array.from(
      { length: 14 },
      (_, index) => `const step${index + 1} = await tools.upkeep.status({});`,
    ).join("\n"),
  },
  null,
  2,
);

const multilineToolOutput = Array.from(
  { length: 12 },
  (_, index) => `line ${index + 1}: upkeep-server active (running)`,
).join("\n");

const streamEvents: ReadonlyArray<Api.ChatEvent> = [
  Api.ChatWorking.make({ working: true }),
  Api.ChatDelta.make({ message: "m_stream", part: 0, text: "Streamed " }),
  Api.ChatDelta.make({ message: "m_stream", part: 0, text: "reply" }),
  Api.ChatEnded.make({ message: "m_stream", part: 0 }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream",
    name: "shell",
    status: "running",
    summary: longToolSummary,
    input: "ssh station systemctl --user status upkeep-server",
    output: multilineToolOutput,
    at: 4000,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream",
    name: "shell",
    status: "running",
    summary: longToolSummary,
    input: multilineToolInput,
    output: multilineToolOutput,
    at: 4500,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream",
    status: "completed",
    output: "done",
    at: 5000,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream_2",
    name: "shell",
    status: "running",
    summary: "git status --short",
    input: multilineToolInput,
    output: multilineToolOutput,
    at: 5500,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream_2",
    status: "completed",
    output: "clean",
    at: 6000,
  }),
  Api.ChatWorking.make({ working: false }),
];

const ui = browser<void, UiAction, Snap>({
  dir: new URL("../dist/", import.meta.url),
  spa: true,
  failOnPageError: false,
  viewport: wideViewport,
  initScript: (ctx) =>
    `const errors = [];
     const recordError = (msg) => {
       errors.push(String(msg));
       if (document.documentElement) {
         document.documentElement.dataset["tearPageErrors"] = JSON.stringify(errors);
       }
     };
     window.addEventListener("error", (event) => {
       if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) {
         event.stopImmediatePropagation();
         event.preventDefault();
         return;
       }
       recordError(event.message ?? event.error);
     }, true);
     window.addEventListener("unhandledrejection", (event) => {
       recordError(event.reason);
     });
     if (location.protocol === "http:" || location.protocol === "https:") {
       localStorage.setItem("upkeep-admin-token", JSON.stringify("tear-token"));
       sessionStorage.setItem("upkeep-api-base", ${JSON.stringify(ctx.urls["api"] ?? "")});
     }
     window.addEventListener("DOMContentLoaded", () => {
       for (const [id, href] of [
         ["link-issue", "https://github.com/timmo001/upkeep/issues/122"],
         ["link-pr", "https://github.com/timmo001/upkeep/pull/10"],
         ["link-inbox", "https://inbox-a.example.test:38079/#thread=msg_01"],
       ]) {
         const anchor = document.createElement("a");
         anchor.id = id;
         anchor.href = href;
         anchor.target = "_blank";
         anchor.textContent = id;
         anchor.style.position = "fixed";
         anchor.style.insetBlockEnd = "0";
         anchor.style.insetInlineStart = "0";
         anchor.style.opacity = "0.01";
         document.body.append(anchor);
       }
     });`,
  act: async (page, action) => {
    switch (action.kind) {
      case "openTask":
        await page
          .locator("aside.rail-column li.task-item a")
          .filter({ hasText: "Fix login flow" })
          .first()
          .click({ force: true });

        return;

      case "expandTaskWorkers":
        await page
          .locator("gw-sheet.task button.fold-toggle")
          .first()
          .click({ force: true });

        return;

      case "openWorkerFromTask":
        await page
          .locator("gw-sheet.task li.worker-row")
          .filter({ hasText: "Worker: fix auth" })
          .first()
          .locator('gw-button[label="Open in chat"]')
          .dispatchEvent("click");

        return;

      case "openSwitcher":
        await page.locator("button.session-switcher").dispatchEvent("click");

        return;

      case "pickSession": {
        const label = Match.value(action.session).pipe(
          Match.when("ses_desktop", () => "Desktop: build"),
          Match.when("ses_worker", () => "Worker: fix auth"),
          Match.when("ses_coord", () => "Coordinator: auth"),
          Match.exhaustive,
        );

        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .getByText(label, { exact: true })
          .first()
          .dispatchEvent("click");

        return;
      }

      case "sendDesktopMessage": {
        const input = page.locator("textarea.composer-input").first();

        await input.fill("ping desktop");
        await page
          .locator('gw-button[label="Send message"]')
          .first()
          .dispatchEvent("click");

        return;
      }

      case "openInboxThread":
        await page
          .locator('aside.rail-column section[aria-label="Plannotator Inbox"]')
          .getByText("Sync conflict", { exact: false })
          .first()
          .dispatchEvent("click");

        return;

      case "pickInboxChoice":
        await page
          .locator("upkeep-inbox-thread .choice-btn")
          .filter({ hasText: action.label })
          .first()
          .dispatchEvent("click");

        return;

      case "openLink":
        await page.locator(`a#${action.id}`).dispatchEvent("click");

        return;

      case "closeLinkTab":
        await page
          .locator(
            `gw-sheet.links upkeep-link-tabs gw-button[label="Close ${action.label}"]`,
          )
          .dispatchEvent("click");

        return;

      case "toggleToolGroup":
        await page.locator(".work-toggle").first().dispatchEvent("click");

        return;

      case "toggleToolRow":
        await page.locator("button.tool-row").first().dispatchEvent("click");

        return;

      case "resize":
        await page.setViewportSize(
          action.narrow ? narrowViewport : wideViewport,
        );

        return;

      case "openAllDetails":
        await page
          .locator("upkeep-session-summary gw-button.all-details")
          .dispatchEvent("click");

        return;

      case "pickMenuDetails":
        await page
          .locator('gw-menu-button[label="Session actions"]')
          .evaluate((element) =>
            element.dispatchEvent(
              new CustomEvent("select", {
                detail: { value: "details" },
                bubbles: true,
                composed: true,
              }),
            ),
          );

        return;

      case "openCaptureFromMenu":
        if (action.from === "jobs") {
          await page.evaluate(() => {
            history.pushState(null, "", new URL("jobs", document.baseURI).href);
            window.dispatchEvent(new PopStateEvent("popstate"));
          });
        }

        await page.keyboard.press("Control+k");
        await page.keyboard.type("Capture");
        await page.keyboard.press("Enter");

        return;

      case "submitCapture":
        await page
          .locator('gw-sheet.capture textarea[aria-label="Note"]')
          .fill("Look into the flaky deploy");
        await page
          .locator("gw-sheet.capture upkeep-capture gw-button[variant=primary]")
          .dispatchEvent("click");

        return;

      case "goChat":
        await page.locator("a.brand").click();

        return;

      case "openVersion":
        await page
          .locator(
            'upkeep-version gw-button[label="Version and recent commits"]',
          )
          .dispatchEvent("click");

        return;

      case "scrollUp":
        await page.evaluate(() => {
          const findLog = (
            root: Document | ShadowRoot | Element,
          ): HTMLElement | null => {
            if (root instanceof Element && root.shadowRoot !== null) {
              const found = findLog(root.shadowRoot);

              if (found !== null) return found;
            }

            const direct = root.querySelector(".log");

            if (direct instanceof HTMLElement) return direct;

            for (const element of root.querySelectorAll("*")) {
              if (element.shadowRoot !== null) {
                const found = findLog(element.shadowRoot);

                if (found !== null) return found;
              }
            }

            return null;
          };

          const log = findLog(document);

          if (log !== null) {
            log.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY: -400,
                bubbles: true,
                cancelable: true,
              }),
            );
            log.scrollTop = Math.max(0, log.scrollTop - 400);
          }
        });

        return;

      case "scrollToBottom":
        await page.evaluate(() => {
          const findLog = (
            root: Document | ShadowRoot | Element,
          ): HTMLElement | null => {
            if (root instanceof Element && root.shadowRoot !== null) {
              const found = findLog(root.shadowRoot);

              if (found !== null) return found;
            }

            const direct = root.querySelector(".log");

            if (direct instanceof HTMLElement) return direct;

            for (const element of root.querySelectorAll("*")) {
              if (element.shadowRoot !== null) {
                const found = findLog(element.shadowRoot);

                if (found !== null) return found;
              }
            }

            return null;
          };

          const log = findLog(document);

          if (log !== null) {
            log.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY: 2400,
                bubbles: true,
                cancelable: true,
              }),
            );
            log.scrollTop = log.scrollHeight;
          }
        });

        return;

      case "clickJumpToLatest":
        await page.locator(".jump-pill").first().dispatchEvent("click");

        return;

      case "closeSheet":
        await page.keyboard.press("Escape");

        return;
    }
  },
  observe: (page) =>
    page.evaluate(() => {
      const deepQueryAll = (
        root: Document | ShadowRoot | Element,
        selector: string,
      ): Array<Element> => {
        const out: Array<Element> = [];

        if (root instanceof Element && root.shadowRoot !== null) {
          out.push(...deepQueryAll(root.shadowRoot, selector));
        }

        out.push(...root.querySelectorAll(selector));

        for (const element of root.querySelectorAll("*")) {
          if (element.shadowRoot !== null) {
            out.push(...deepQueryAll(element.shadowRoot, selector));
          }
        }

        return out;
      };

      const deepQuery = (
        selector: string,
        root: Document | ShadowRoot | Element = document,
      ): Element | null => deepQueryAll(root, selector)[0] ?? null;

      const composer = deepQuery('textarea[aria-label="Message the agent"]');
      const switcher = deepQuery("button.session-switcher");

      const optionList = deepQuery(
        'gw-option-list[label="Sessions and subagents"]',
      );

      const sessionTree: ReadonlyArray<SessionTreeNode> =
        optionList !== null &&
        "options" in optionList &&
        Array.isArray(optionList.options)
          ? optionList.options
          : [];

      const deepText = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";

        let text = "";

        if (node instanceof Element && node.shadowRoot !== null) {
          text += deepText(node.shadowRoot);
        }

        for (const child of node.childNodes) {
          text += deepText(child);
        }

        return text;
      };

      const assistantTexts = deepQueryAll(
        document,
        "article.message.assistant",
      ).map((element) => deepText(element).trim());

      const rail = deepQuery("aside.rail-column");

      const taskLinks =
        rail === null ? [] : deepQueryAll(rail, "li.task-item a");

      const isOpen = (element: Element | null | undefined): boolean => {
        if (element === null || element === undefined) return false;

        if ("open" in element && element.open === true) return true;

        if (element.hasAttribute("open")) return true;

        try {
          if (element.matches(":popover-open")) return true;
        } catch {
          // ignore
        }

        return false;
      };

      const taskSheet = deepQuery("gw-sheet.task");
      const taskSheetOpen = isOpen(taskSheet);

      const taskFoldVisible =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "button.fold-toggle").length > 0
          : false;

      const workerOpenBtn =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "li.worker-row").some(
              (row) =>
                (row.textContent ?? "").includes("Worker: fix auth") &&
                deepQuery('gw-button[label="Open in chat"]', row) !== null,
            )
          : false;

      const inboxSection =
        rail === null
          ? null
          : deepQuery('section[aria-label="Plannotator Inbox"]', rail);

      const inboxThreadLinkVisible =
        inboxSection !== null &&
        (inboxSection.textContent ?? "").includes("Sync conflict");

      const inboxThread = deepQuery("upkeep-inbox-thread");
      const inboxSheet = deepQuery("gw-sheet.thread");

      const inboxSheetOpen =
        inboxThread !== null && (inboxSheet === null || isOpen(inboxSheet));

      const checkedChoiceEl =
        inboxThread === null
          ? null
          : deepQuery(
              '.choice-btn[aria-checked="true"] .choice-label',
              inboxThread,
            );

      const linkTabsHost = deepQuery("upkeep-link-tabs");
      const linksSheet = deepQuery("gw-sheet.links");

      const linkTabs =
        linkTabsHost !== null && (linksSheet === null || isOpen(linksSheet))
          ? deepQueryAll(linkTabsHost, '[role="tab"]').map((element) =>
              (element.textContent ?? "").trim(),
            )
          : [];

      const linkThread =
        linkTabsHost !== null && (linksSheet === null || isOpen(linksSheet))
          ? deepQuery("upkeep-inbox-thread", linkTabsHost)
          : null;

      const popover = optionList?.closest("gw-popover");

      const switcherOpen =
        optionList !== null &&
        (popover === null || popover === undefined ? true : isOpen(popover));

      const rawErrors: unknown = JSON.parse(
        document.documentElement.dataset["tearPageErrors"] ?? "[]",
      );

      const pageErrors = Array.isArray(rawErrors)
        ? rawErrors.map((item) => String(item))
        : [];

      const toolGroup = deepQuery(".work-toggle");
      const toolRow = deepQuery("button.tool-row");
      const toolSpinnerEl = deepQuery(".work-toggle gw-spinner");
      const spinnerRect = toolSpinnerEl?.getBoundingClientRect();
      const log = deepQuery(".log");
      const jumpPill = deepQuery(".jump-pill");

      const metaChip = deepQuery(".session-context-chip");
      const metaModel = deepQuery(".session-meta-model");

      const metaGap =
        metaChip !== null && metaModel !== null
          ? metaModel.getBoundingClientRect().left -
            metaChip.getBoundingClientRect().right
          : null;

      const statusSection =
        rail === null
          ? null
          : deepQuery('section[aria-label="Upkeep status"]', rail);

      const statusRows =
        statusSection === null
          ? []
          : deepQueryAll(statusSection, "a.status-row").map((row) => ({
              label: (deepQuery(".label", row)?.textContent ?? "").trim(),
              text: deepText(row).replaceAll(/\s+/g, " ").trim(),
            }));

      const railSessionHost = deepQuery("upkeep-session-summary");

      const railSessionEl =
        railSessionHost === null
          ? null
          : deepQuery(".summary-title", railSessionHost);

      const sessionMenu = deepQuery('gw-menu-button[label="Session actions"]');

      const menuItems: ReadonlyArray<{ readonly label: string }> =
        sessionMenu !== null &&
        "items" in sessionMenu &&
        Array.isArray(sessionMenu.items)
          ? sessionMenu.items
          : [];

      const detailsHost = deepQuery("upkeep-session-details");

      const detailsSheet =
        detailsHost === null ? null : deepQuery("gw-sheet", detailsHost);

      const machineOf = (host: Element | null) => {
        const text = deepQuery(
          ".session-meta-machine",
          host ?? undefined,
        )?.textContent;

        return host === null || text === undefined || text === null
          ? null
          : text.trim();
      };

      const workerSubs =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "li.worker-row .worker-sub").map((each) =>
              (each.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
            )
          : [];

      const taskItem =
        rail === null
          ? undefined
          : deepQueryAll(rail, "li.task-item").find((each) =>
              (each.textContent ?? "").includes("Fix login flow"),
            );

      const pill =
        taskItem === undefined ? null : deepQuery(".worker-pill", taskItem);

      const taskSections =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "div.section")
              .map((section) => ({
                heading: (
                  deepQuery(".section-heading", section)?.textContent ?? ""
                ).trim(),
                rows: deepQueryAll(section, "li.worker-row").map((row) =>
                  (row.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
                ),
              }))
              .filter((section) => section.rows.length > 0)
          : [];

      const versionHost = deepQuery("upkeep-version");

      const versionSheet =
        versionHost === null ? null : deepQuery("gw-sheet", versionHost);

      const versionSheetOpen = isOpen(versionSheet);

      // Counts each distinct element ever drawn, by marking the ones seen, so
      // a redraw that recreates the chat or the rail shows as a second one
      const seen = (element: Element | null, key: string): number => {
        const root = document.documentElement;
        const count = Number(root.dataset[key] ?? "0");

        if (!(element instanceof HTMLElement)) return count;

        if (element.dataset["tearSeen"] === undefined) {
          element.dataset["tearSeen"] = "1";
          root.dataset[key] = String(count + 1);

          return count + 1;
        }

        return count;
      };

      const chat = deepQuery("upkeep-chat");
      const railElement = deepQuery("aside.rail-column upkeep-rail");
      const conversation = deepQuery("section.conversation");

      // A whole-part card skeleton in the chat or the rail would be the old
      // generic loading state
      const genericSkeletons = [conversation, rail].reduce(
        (sum, region) =>
          region === null
            ? sum
            : sum + deepQueryAll(region, "gw-card[loading]").length,
        0,
      );

      return {
        brandText: (deepQuery("a.brand")?.textContent ?? "")
          .replaceAll(/\s+/g, " ")
          .trim(),
        versionButton:
          versionHost !== null &&
          deepQuery(
            'gw-button[label="Version and recent commits"]',
            versionHost,
          ) !== null,
        versionSheetOpen,
        versionShown:
          versionSheetOpen && versionHost !== null
            ? (deepQuery("[data-version]", versionHost)?.getAttribute(
                "data-version",
              ) ?? null)
            : null,
        commitRows:
          versionSheetOpen && versionHost !== null
            ? deepQueryAll(versionHost, "li[data-sha]").map((row) => ({
                sha: row.getAttribute("data-sha") ?? "",
                place: row.className,
              }))
            : [],
        taskWorkerPill:
          pill === null
            ? null
            : (pill.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
        taskSections,
        railMachine: machineOf(railSessionHost),
        detailsMachine: isOpen(detailsSheet) ? machineOf(detailsHost) : null,
        workerSubs,
        headerTitle: (
          deepQuery(".session-switcher-title")?.textContent ?? ""
        ).trim(),
        railSessionTitle:
          railSessionEl === null
            ? null
            : (railSessionEl.textContent ?? "").trim(),
        menuItems,
        detailsSheetOpen: isOpen(detailsSheet),
        detailsSheetHeading: detailsSheet?.getAttribute("heading") ?? null,
        chatPresent: chat !== null,
        chatBarVisible: deepQuery("header.chat-bar") !== null,
        railVisible: railElement !== null,
        transcriptSkeleton: deepQuery(".transcript-skeleton") !== null,
        railTaskSkeleton:
          rail !== null &&
          deepQuery('ul.task-list[aria-busy="true"]', rail) !== null,
        genericSkeletons,
        chatsSeen: seen(chat, "tearChatsSeen"),
        railsSeen: seen(railElement, "tearRailsSeen"),
        statusRows,
        captureSheetOpen: isOpen(deepQuery("gw-sheet.capture")),
        captureHeaderButton:
          deepQuery('.chat-bar gw-button[label="Capture"]') !== null,
        onJobsPage: location.pathname.endsWith("/jobs"),
        metaGap,
        toolGroupPresent: toolGroup !== null,
        toolGroupOpen: toolGroup?.getAttribute("aria-expanded") === "true",
        toolRowPresent: toolRow !== null,
        toolRowOpen: toolRow?.getAttribute("aria-expanded") === "true",
        toolDetailVisible: deepQuery(".tool-detail") !== null,
        toolSpinner:
          spinnerRect === undefined
            ? null
            : { width: spinnerRect.width, height: spinnerRect.height },
        logScrollTop: log?.scrollTop ?? 0,
        logScrollHeight: log?.scrollHeight ?? 0,
        logClientHeight: log?.clientHeight ?? 0,
        jumpToLatestVisible: jumpPill !== null,
        pageErrors,
        composerVisible: composer !== null,
        switcherText: (switcher?.textContent ?? "").trim(),
        switcherOpen,
        sessionTree,
        assistantTexts,
        taskLinkVisible: taskLinks.some((element) =>
          (element.textContent ?? "").includes("Fix login flow"),
        ),
        taskSheetOpen,
        taskFoldVisible,
        workerOpenButtonVisible: workerOpenBtn,
        inboxThreadLinkVisible,
        inboxSheetOpen,
        inboxCheckedChoice: checkedChoiceEl?.textContent?.trim() ?? null,
        linkTabs,
        linkThreadText:
          linkThread === null
            ? null
            : deepText(linkThread).replaceAll(/\s+/g, " ").trim(),
      };
    }),
});

export default test<Action, Ref, { ui: typeof ui }>({
  id: "dashboard-flows",
  maxSteps: 60,
  horizonMs: 60,
  services: ["api"],
  links: { ui: ["api"] },
  hosts: { ui },
  state: (): Ref => ({
    startedSse: [],
    chatGetCount: 0,
    chatGetCountAtStreamStart: null,
    streamStep: 0,
    streamPromoted: false,
    activeSession: "ses_coord",
    desktopMessageMachine: null,
    pickedInboxChoice: null,
    openLinks: [],
    inboxRefreshed: false,
    groupPin: null,
    rowPin: null,
    toolPinsStale: false,
    narrow: false,
    detailsOpened: false,
    captureSubmits: 0,
    captureRequests: 0,
    captureOpens: 0,
    versionOpened: false,
    resized: false,
    leftChat: false,
    tasksReplies: 0,
    openedSessions: [],
    switched: false,
    shepherdAnswered: false,
    userScrolledUp: false,
  }),
  choices(w): Choice<Action>[] {
    const snap = decodeSnap(w.snapshots.ui);

    // 1. Drain unanswered one-shot API requests first so boot & fetches settle
    const pendingOneShot = w.calls.filter((call) => {
      const pathname = new URL(call.path, "http://api.tear.localhost").pathname;

      return !isSsePath(pathname);
    });

    if (pendingOneShot.length > 0) {
      return pendingOneShot.map((call) =>
        choice<Action>(
          apiAction(call.id, answerOneShot(call, w.state.activeSession)),
          4,
        ),
      );
    }

    // 2. Open any unstarted SSE streams with their SSE headers
    const unstartedSse = w.calls.filter((call) => {
      const pathname = new URL(call.path, "http://api.tear.localhost").pathname;

      return isSsePath(pathname) && !w.state.startedSse.includes(call.id);
    });

    if (unstartedSse.length > 0) {
      return unstartedSse.map((call) =>
        choice<Action>(apiAction(call.id, reply.sseHead()), 4),
      );
    }

    const out: Array<Choice<Action>> = [];

    // 3. Stream chat deltas on the open /api/chat/events SSE connection
    const chatSse = w.calls.find((call) => {
      const pathname = new URL(call.path, "http://api.tear.localhost").pathname;

      return (
        pathname === "/api/chat/events" && w.state.startedSse.includes(call.id)
      );
    });

    if (
      chatSse !== undefined &&
      snap.composerVisible &&
      w.state.activeSession === "ses_coord" &&
      w.state.streamStep < streamEvents.length
    ) {
      const event = streamEvents[w.state.streamStep];

      if (event !== undefined) {
        out.push(
          choice<Action>(apiAction(chatSse.id, reply.sseJson(event)), 3),
        );
      }
    }

    // 4. Push live InboxChange SSE refresh while an Inbox draft pick is held
    const inboxSse = w.calls.find((call) => {
      const pathname = new URL(call.path, "http://api.tear.localhost").pathname;

      return (
        pathname === "/api/inbox/events" && w.state.startedSse.includes(call.id)
      );
    });

    if (
      inboxSse !== undefined &&
      snap.inboxSheetOpen &&
      w.state.pickedInboxChoice !== null &&
      !w.state.inboxRefreshed
    ) {
      out.push(
        choice<Action>(
          apiAction(inboxSse.id, reply.sseJson({ pairing: "ibx_1" })),
          3,
        ),
      );
    }

    // 5. User actions on the dashboard
    if (snap.versionSheetOpen) {
      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.detailsSheetOpen) {
      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.captureSheetOpen) {
      out.push(
        choice<Action>({ ui: { kind: "submitCapture" } }, 3),
        choice<Action>({ ui: { kind: "closeSheet" } }),
      );
    } else if (snap.taskSheetOpen) {
      if (snap.workerOpenButtonVisible) {
        out.push(choice<Action>({ ui: { kind: "openWorkerFromTask" } }, 3));
      } else if (snap.taskFoldVisible) {
        out.push(choice<Action>({ ui: { kind: "expandTaskWorkers" } }, 3));
      }

      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.inboxSheetOpen) {
      if (w.state.pickedInboxChoice === null) {
        out.push(
          choice<Action>(
            { ui: { kind: "pickInboxChoice", label: "Local" } },
            3,
          ),
        );
      }

      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.linkTabs.length > 0) {
      if (!w.state.openLinks.includes("timmo001/upkeep#10")) {
        out.push(
          choice<Action>({ ui: { kind: "openLink", id: "link-pr" } }, 2),
        );
      }

      if (!w.state.openLinks.includes(inboxLinkLabel)) {
        out.push(
          choice<Action>({ ui: { kind: "openLink", id: "link-inbox" } }, 2),
        );
      }

      for (const tab of snap.linkTabs) {
        out.push(
          choice<Action>({ ui: { kind: "closeLinkTab", label: tab } }, 2),
        );
      }
    } else if (snap.switcherOpen) {
      out.push(
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_coord" } },
          2,
        ),
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_worker" } },
          2,
        ),
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_desktop" } },
          3,
        ),
      );
    } else if (snap.composerVisible) {
      if (
        w.state.activeSession === "ses_desktop" &&
        w.state.desktopMessageMachine === null
      ) {
        out.push(choice<Action>({ ui: { kind: "sendDesktopMessage" } }, 4));
      }

      if (snap.taskLinkVisible) {
        out.push(choice<Action>({ ui: { kind: "openTask" } }, 2));
      }

      out.push(choice<Action>({ ui: { kind: "openSwitcher" } }, 2));

      if (snap.inboxThreadLinkVisible) {
        out.push(choice<Action>({ ui: { kind: "openInboxThread" } }, 2));
      }

      out.push(
        choice<Action>({ ui: { kind: "openLink", id: "link-issue" } }, 2),
        choice<Action>({ ui: { kind: "openLink", id: "link-inbox" } }, 2),
      );

      if (snap.toolGroupPresent) {
        out.push(choice<Action>({ ui: { kind: "toggleToolGroup" } }, 2));
      }

      if (snap.toolRowPresent) {
        out.push(choice<Action>({ ui: { kind: "toggleToolRow" } }, 2));
      }

      out.push(
        choice<Action>({ ui: { kind: "resize", narrow: !w.state.narrow } }, 2),
        choice<Action>({ ui: { kind: "openCaptureFromMenu", from: "chat" } }),
        choice<Action>({ ui: { kind: "openCaptureFromMenu", from: "jobs" } }),
      );

      if (snap.versionButton) {
        out.push(choice<Action>({ ui: { kind: "openVersion" } }));
      }

      if (snap.railSessionTitle !== null) {
        out.push(choice<Action>({ ui: { kind: "openAllDetails" } }, 2));
      }

      if (hasDetailsItem(snap)) {
        out.push(choice<Action>({ ui: { kind: "pickMenuDetails" } }, 2));
      }

      if (
        snap.logScrollHeight > snap.logClientHeight + 80 &&
        !w.state.userScrolledUp
      ) {
        out.push(choice<Action>({ ui: { kind: "scrollUp" } }, 2));
      }

      if (snap.jumpToLatestVisible) {
        out.push(
          choice<Action>({ ui: { kind: "clickJumpToLatest" } }, 3),
          choice<Action>({ ui: { kind: "scrollToBottom" } }, 2),
        );
      }
    } else if (snap.onJobsPage) {
      out.push(
        choice<Action>(
          { ui: { kind: "openCaptureFromMenu", from: "jobs" } },
          2,
        ),
        choice<Action>({ ui: { kind: "goChat" } }),
        choice<Action>({ ui: { kind: "openVersion" } }),
      );
    }

    return out;
  },
  act(w, action) {
    if ("ui" in action) {
      const uiAction = action.ui;

      const firstRowRunning =
        w.state.streamStep === toolRunningStep ||
        w.state.streamStep === toolInputGrownStep;

      const groupActive =
        firstRowRunning || w.state.streamStep === tool2RunningStep;

      if (uiAction.kind === "openCaptureFromMenu") {
        w.state = { ...w.state, captureOpens: w.state.captureOpens + 1 };
      }

      const remountsChat =
        (uiAction.kind === "openCaptureFromMenu" && uiAction.from === "jobs") ||
        uiAction.kind === "goChat" ||
        uiAction.kind === "submitCapture";

      if (uiAction.kind === "submitCapture") {
        w.state = { ...w.state, captureSubmits: w.state.captureSubmits + 1 };
      }

      // The chat unmounts off its page and starts afresh when it comes back
      if (remountsChat) {
        w.state = {
          ...w.state,
          leftChat: true,
          streamStep: 0,
          streamPromoted: false,
          chatGetCountAtStreamStart: null,
          toolPinsStale: true,
        };
      }

      if (uiAction.kind === "toggleToolGroup") {
        w.state = {
          ...w.state,
          groupPin: !(w.state.groupPin ?? groupActive),
        };
      } else if (uiAction.kind === "toggleToolRow") {
        w.state = {
          ...w.state,
          rowPin: !(w.state.rowPin ?? firstRowRunning),
        };
      } else if (uiAction.kind === "scrollUp") {
        w.state = { ...w.state, userScrolledUp: true };
      } else if (
        uiAction.kind === "scrollToBottom" ||
        uiAction.kind === "clickJumpToLatest"
      ) {
        w.state = { ...w.state, userScrolledUp: false };
      } else if (
        uiAction.kind === "openWorkerFromTask" ||
        uiAction.kind === "pickSession"
      ) {
        w.state = {
          ...w.state,
          toolPinsStale:
            w.state.toolPinsStale ||
            w.state.groupPin !== null ||
            w.state.rowPin !== null,
          userScrolledUp: false,
        };
      }

      if (uiAction.kind === "openWorkerFromTask") {
        w.state = {
          ...w.state,
          switched: true,
          activeSession: "ses_worker",
          streamStep: 0,
          streamPromoted: false,
          chatGetCountAtStreamStart: null,
        };
      } else if (uiAction.kind === "pickSession") {
        w.state = {
          ...w.state,
          switched: true,
          activeSession: uiAction.session,
          streamStep: 0,
          streamPromoted: false,
          chatGetCountAtStreamStart: null,
        };
      } else if (uiAction.kind === "pickInboxChoice") {
        w.state = { ...w.state, pickedInboxChoice: uiAction.label };
      } else if (uiAction.kind === "resize") {
        w.state = { ...w.state, narrow: uiAction.narrow, resized: true };
      } else if (
        uiAction.kind === "openAllDetails" ||
        uiAction.kind === "pickMenuDetails"
      ) {
        w.state = { ...w.state, detailsOpened: true };
      } else if (uiAction.kind === "openVersion") {
        w.state = { ...w.state, versionOpened: true };
      } else if (uiAction.kind === "closeSheet") {
        w.state = {
          ...w.state,
          pickedInboxChoice: null,
          inboxRefreshed: false,
          detailsOpened: false,
          versionOpened: false,
        };
      } else if (uiAction.kind === "openLink") {
        const labels = {
          "link-issue": "timmo001/upkeep#122",
          "link-pr": "timmo001/upkeep#10",
          "link-inbox": inboxLinkLabel,
        };

        const label = labels[uiAction.id];

        if (!w.state.openLinks.includes(label)) {
          w.state = { ...w.state, openLinks: [...w.state.openLinks, label] };
        }
      } else if (uiAction.kind === "closeLinkTab") {
        w.state = {
          ...w.state,
          openLinks: w.state.openLinks.filter(
            (item) => item !== uiAction.label,
          ),
        };
      }

      w.hosts["ui"]?.send(uiAction);

      return;
    }

    const entry = action.api;
    const call = w.calls.find((item) => item.id === entry.call);

    const pathname =
      call === undefined
        ? ""
        : new URL(call.path, "http://api.tear.localhost").pathname;

    const wasStarted = w.state.startedSse.includes(entry.call);

    if (isSsePath(pathname) && !wasStarted) {
      w.state = {
        ...w.state,
        startedSse: [...w.state.startedSse, entry.call],
      };
    } else if (pathname === "/api/tasks/capture" && call?.method === "POST") {
      w.state = { ...w.state, captureRequests: w.state.captureRequests + 1 };
    } else if (
      pathname === "/api/chat/messages" &&
      call?.method === "POST" &&
      w.state.activeSession === "ses_desktop"
    ) {
      const BodyStruct = Schema.Struct({
        machine: Schema.optionalKey(Schema.String),
        session: Schema.optionalKey(Schema.String),
      });

      const parsed = Schema.decodeUnknownOption(
        Schema.Union([BodyStruct, Schema.fromJsonString(BodyStruct)]),
      )(call.body);

      w.state = {
        ...w.state,
        desktopMessageMachine: Option.match(parsed, {
          onNone: () => "",
          onSome: (value) => value.machine ?? "",
        }),
      };
    } else if (pathname === "/api/chat" && call?.method === "GET") {
      // The default chat answers as the coordinator's session
      const session =
        new URL(call.path, "http://api.tear.localhost").searchParams.get(
          "session",
        ) ?? "ses_coord";

      w.state = {
        ...w.state,
        chatGetCount: w.state.chatGetCount + 1,
        openedSessions: w.state.openedSessions.includes(session)
          ? w.state.openedSessions
          : [...w.state.openedSessions, session],
      };
    } else if (pathname === "/api/tasks") {
      w.state = { ...w.state, tasksReplies: w.state.tasksReplies + 1 };
    } else if (pathname === "/api/shepherd") {
      w.state = { ...w.state, shepherdAnswered: true };
    } else if (pathname === "/api/chat/events" && wasStarted) {
      const nextStep = w.state.streamStep + 1;

      w.state = {
        ...w.state,
        streamStep: nextStep,
        chatGetCountAtStreamStart:
          w.state.streamStep === 0
            ? w.state.chatGetCount
            : w.state.chatGetCountAtStreamStart,
        streamPromoted: nextStep >= streamEvents.length,
      };
    } else if (pathname === "/api/inbox/events" && wasStarted) {
      w.state = { ...w.state, inboxRefreshed: true };
    }

    w.services["api"]?.reply(entry.call, entry.part);
  },
  check(w) {
    const snap = decodeSnap(w.snapshots.ui);

    expect(snap.pageErrors, "no-page-errors").toEqual([]);

    // The Capture button left the chat header for the menu
    expect(
      snap.captureHeaderButton,
      "no-capture-button-in-chat-header",
    ).toEqual(false);

    // The sheet only opens from the menu, on any page, and files each capture once
    if (snap.captureSheetOpen) {
      assert(
        w.state.captureOpens > 0,
        "capture-opens-from-menu",
        "the Capture sheet opened without the menu item being picked",
      );
    }

    assert(
      w.state.captureRequests <= w.state.captureSubmits,
      "capture-filed-once-per-submit",
      `${w.state.captureRequests} captures filed for ${w.state.captureSubmits} submits`,
    );

    // The version is a button of its own, never text beside the brand
    assert(
      !snap.brandText.includes(runningVersion) &&
        !snap.brandText.includes("0.0.0"),
      "no-version-in-app-bar",
      `the brand reads ${snap.brandText}`,
    );

    // The button opens the drawer, which shows the running version and
    // places each commit against it: newer ones not live yet
    if (w.state.versionOpened) {
      expect(snap.versionSheetOpen, "version-button-opens-drawer").toEqual(
        true,
      );
      expect(snap.versionShown, "drawer-shows-running-version").toEqual(
        runningVersion,
      );
    }

    for (const row of snap.commitRows)
      expect(row.place, `commit-${row.sha.slice(0, 7)}-placed`).toEqual(
        expectedPlaces.get(row.sha) ?? "unknown commit",
      );

    // Loading: the real frame draws at once, with a skeleton shaped like each
    // part only where that part's data hasn't arrived, never one whole card
    expect(snap.genericSkeletons, "no-generic-card-skeleton").toEqual(0);

    // A narrow window keeps the rail in its drawer, so its checks hold while
    // it's wide
    if (snap.chatPresent) {
      expect(
        {
          chatBar: snap.chatBarVisible,
          composer: snap.composerVisible,
          rail: snap.railVisible,
        },
        "frame-drawn-while-loading",
      ).toEqual({ chatBar: true, composer: true, rail: !w.state.narrow });

      if (w.state.chatGetCount === 0) {
        expect(
          snap.transcriptSkeleton,
          "transcript-skeleton-until-first-read",
        ).toEqual(true);
      }

      if (w.state.tasksReplies === 0 && !w.state.narrow) {
        expect(snap.railTaskSkeleton, "rail-task-skeleton-until-read").toEqual(
          true,
        );
      }
    }

    // Switching sessions keeps the same chat and rail drawn, rather than
    // redrawing the page, and only the transcript shows a skeleton. Coming
    // back from another page draws them afresh, so this holds until then
    if (!w.state.leftChat) {
      expect(snap.chatsSeen <= 1, "chat-never-redrawn-whole").toEqual(true);
    }

    // Moving between a wide and a narrow window draws the rail in its new
    // place, so this holds until the first resize
    if (!w.state.resized && !w.state.leftChat) {
      expect(snap.railsSeen <= 1, "rail-never-redrawn-whole").toEqual(true);
    }

    if (snap.transcriptSkeleton) {
      // A session already read in this tab shows from the cache at once
      expect(
        w.state.openedSessions.includes(w.state.activeSession),
        "no-skeleton-for-an-opened-session",
      ).toEqual(false);

      if (w.state.switched && !w.state.narrow) {
        expect(
          {
            railTaskSkeleton: snap.railTaskSkeleton,
            tasks: snap.taskLinkVisible,
          },
          "only-the-transcript-loads-on-switch",
        ).toEqual({ railTaskSkeleton: false, tasks: true });
      }
    }

    if (snap.metaGap !== null) {
      expect(snap.metaGap >= 6, "context-badge-clear-of-model-label").toEqual(
        true,
      );
    }

    // 0. The rail's status block always lists every row in its fixed order,
    // so Shepherd stays visible at 0 while the waiting proposal has a count
    const proposalsRow = snap.statusRows.find(
      (row) => row.label === "Proposals",
    );

    if (proposalsRow !== undefined && proposalsRow.text !== "Proposals 0") {
      expect(
        snap.statusRows.map((row) => row.label),
        "rail-status-shows-every-row",
      ).toEqual(statusRowLabels);
      // Until Shepherd's own read answers, its count is a chip skeleton
      expect(
        snap.statusRows.find((row) => row.label === "Shepherd")?.text,
        "rail-status-shepherd-at-zero",
      ).toEqual(w.state.shepherdAnswered ? "Shepherd 0" : "Shepherd");
    }

    // 0b. Session details live in one place: docked in the wide rail for the
    // session open in the chat (the 800px-tall viewport has room), with no
    // "Session details" menu item; on a narrow viewport there's no block and
    // the menu item is back
    if (snap.composerVisible && snap.menuItems.length > 0) {
      expect(
        snap.railSessionTitle,
        w.state.narrow
          ? "no-session-block-when-narrow"
          : "session-block-follows-current-session",
      ).toEqual(w.state.narrow ? null : snap.headerTitle);
      expect(
        hasDetailsItem(snap),
        "session-details-menu-item-only-without-block",
      ).toEqual(snap.railSessionTitle === null);
    }

    // 0b2. Where a session runs shows beside its directory, as the machine's
    // name capitalised ("Station" or "Desktop"), in the rail block, the sheet
    // and the task drawer's worker rows
    const expectedMachine =
      w.state.activeSession === "ses_desktop" ? "Desktop" : "Station";

    if (snap.railSessionTitle !== null)
      expect(snap.railMachine, "rail-shows-session-machine").toEqual(
        expectedMachine,
      );

    if (snap.detailsSheetOpen)
      expect(snap.detailsMachine, "sheet-shows-session-machine").toEqual(
        expectedMachine,
      );

    for (const sub of snap.workerSubs)
      assert(
        sub.includes("on Station"),
        "worker-row-shows-session-machine",
        `worker row says ${sub}`,
      );

    // 0b3. The coordinator's own link on a task (worker_start adds it) makes it
    // the task's coordinator: the rail counts only the running worker, and the
    // sheet lists the coordinator under its own heading, never under Workers
    if (snap.taskWorkerPill !== null)
      expect(snap.taskWorkerPill, "rail-counts-only-workers").toEqual(
        "1 worker",
      );

    if (snap.taskSections.length > 0) {
      const rowsUnder = (heading: string) =>
        snap.taskSections
          .filter((section) => section.heading === heading)
          .flatMap((section) => section.rows);

      assert(
        !rowsUnder("Workers").some((row) => row.includes("Coordinator: auth")),
        "coordinator-not-a-task-worker",
        `coordinator listed as a worker: ${JSON.stringify(snap.taskSections)}`,
      );
      assert(
        rowsUnder("Coordinator").some((row) =>
          row.includes("Coordinator: auth"),
        ),
        "task-shows-its-coordinator",
        `no Coordinator section: ${JSON.stringify(snap.taskSections)}`,
      );
    }

    // 0c. "All details" and the menu item open the full sheet for that session
    if (w.state.detailsOpened) {
      expect(snap.detailsSheetOpen, "details-sheet-opens").toEqual(true);
      expect(snap.detailsSheetHeading, "details-sheet-for-session").toEqual(
        snap.headerTitle,
      );
    }

    // 1. Streaming deltas, part end and turn end never trigger a full GET /api/chat reload
    if (w.state.chatGetCountAtStreamStart !== null) {
      expect(w.state.chatGetCount, "no-full-chat-reload-on-deltas").toEqual(
        w.state.chatGetCountAtStreamStart,
      );
    }

    // 2. Promoted streamed assistant text stays in the transcript without losing earlier messages
    if (
      w.state.streamPromoted &&
      w.state.activeSession === "ses_coord" &&
      snap.composerVisible
    ) {
      const joined = snap.assistantTexts.join("\n");

      assert(
        joined.includes("Coordinator ready"),
        "earlier-turn-preserved",
        `lost earlier turn after promotion: ${JSON.stringify(snap.assistantTexts)}`,
      );
      assert(
        joined.includes("Streamed reply"),
        "streamed-text-promoted",
        `promoted text missing from transcript: ${JSON.stringify(snap.assistantTexts)}`,
      );
    }

    // 3. Sessions & subagents tree nests worker under coordinator, labels
    // sessions from multiple machines, and shows offline machines
    if (snap.switcherOpen && snap.sessionTree.length > 0) {
      assert(
        hasNestedChild(
          snap.sessionTree,
          "station\0ses_coord",
          "station\0ses_worker",
        ),
        "worker-nested-under-coordinator",
        `ses_worker not nested under ses_coord: ${JSON.stringify(snap.sessionTree)}`,
      );

      const stationNode = snap.sessionTree.find(
        (node) => node.value === "station\0ses_coord",
      );

      const desktopNode = snap.sessionTree.find(
        (node) => node.value === "desktop\0ses_desktop",
      );

      const offlineNode = snap.sessionTree.find(
        (node) => node.value === "offline:laptop",
      );

      assert(
        stationNode?.description?.includes("Station") === true,
        "station-session-labelled-by-machine",
        `Station session missing machine label: ${JSON.stringify(stationNode)}`,
      );

      if (desktopNode !== undefined) {
        assert(
          desktopNode.description?.includes("Desktop") === true,
          "desktop-session-labelled-by-machine",
          `Desktop session missing machine label: ${JSON.stringify(desktopNode)}`,
        );
      }

      if (offlineNode !== undefined) {
        expect(offlineNode.group, "offline-machine-group").toEqual("Offline");
        expect(offlineNode.chip, "offline-machine-chip").toEqual("Offline");
        expect(offlineNode.disabled, "offline-machine-disabled").toEqual(true);
      }
    }

    // 3b. Sending a message in a Desktop session targets Desktop
    if (w.state.desktopMessageMachine !== null) {
      expect(
        w.state.desktopMessageMachine,
        "desktop-action-goes-to-desktop",
      ).toEqual("desktop");
    }

    // 4. Unsent Inbox draft pick survives live InboxChange SSE refreshes
    if (snap.inboxSheetOpen && w.state.pickedInboxChoice !== null) {
      expect(
        snap.inboxCheckedChoice,
        "draft-pick-preserved-across-refresh",
      ).toEqual(w.state.pickedInboxChoice);
    }

    // 5. In-app link tabs match opened minus closed, with no duplicates
    if (snap.linkTabs.length > 0) {
      expect(snap.linkTabs.length, "unique-link-tabs").toEqual(
        new Set(snap.linkTabs).size,
      );
      expect(snap.linkTabs, "link-tabs-match-state").toEqual(w.state.openLinks);

      // A link to an Inbox thread shows Upkeep's own thread view, from
      // whichever machine's Inbox the link names, never the framing notice
      if (w.state.openLinks.includes(inboxLinkLabel)) {
        const text = snap.linkThreadText ?? "";

        expect(
          /Loading thread|Where should the losing edit go/.test(text),
          "inbox-link-shows-thread",
        ).toEqual(true);
      }
    }

    // 6. A running tool opens its group and row with a square spinner; manual
    // toggles win, and an unpinned one folds again once it completes
    const toolStarted = w.state.streamStep >= toolRunningStep;

    const firstRowRunning =
      w.state.streamStep === toolRunningStep ||
      w.state.streamStep === toolInputGrownStep;

    const groupActive =
      firstRowRunning || w.state.streamStep === tool2RunningStep;

    if (
      toolStarted &&
      w.state.activeSession === "ses_coord" &&
      !w.state.toolPinsStale &&
      snap.toolGroupPresent &&
      snap.composerVisible
    ) {
      if (groupActive && snap.toolSpinner !== null) {
        assert(
          snap.toolSpinner.width > 0 &&
            Math.abs(snap.toolSpinner.width - snap.toolSpinner.height) < 0.5,
          "running-tool-spinner-square",
          `spinner is ${snap.toolSpinner.width}x${snap.toolSpinner.height}`,
        );
      }

      expect(
        snap.toolGroupOpen,
        "tool-group-open-follows-running-unless-pinned",
      ).toEqual(w.state.groupPin ?? groupActive);

      if (snap.toolGroupOpen) {
        expect(
          snap.toolRowOpen,
          "tool-row-open-follows-running-unless-pinned",
        ).toEqual(w.state.rowPin ?? firstRowRunning);

        if (w.state.streamStep < tool2RunningStep) {
          expect(snap.toolDetailVisible, "tool-detail-matches-row").toEqual(
            snap.toolRowOpen,
          );
        }
      }
    }

    // 7. Chat autoscroll invariants:
    // - Never show "Jump to latest" when at the bottom (or when content fits)
    // - While pinned (user has not scrolled up), streaming and tool
    //   expand/collapse keep the transcript pinned at the bottom with
    //   "Jump to latest" hidden
    // - Genuine upward scroll detaches and shows "Jump to latest"
    if (snap.composerVisible && snap.logClientHeight > 0) {
      const distanceFromBottom = Math.max(
        0,
        snap.logScrollHeight - snap.logScrollTop - snap.logClientHeight,
      );

      const isOverflowing = snap.logScrollHeight > snap.logClientHeight + 1;
      const atBottom = distanceFromBottom <= 32;

      if (atBottom) {
        expect(snap.jumpToLatestVisible, "jump-hidden-at-bottom").toEqual(
          false,
        );
      }

      if (!w.state.userScrolledUp) {
        assert(
          atBottom,
          "pinned-stays-at-bottom",
          `expected pinned at bottom, got distance=${distanceFromBottom} (top=${snap.logScrollTop}, height=${snap.logScrollHeight}, client=${snap.logClientHeight}, streamStep=${w.state.streamStep})`,
        );
        expect(snap.jumpToLatestVisible, "jump-hidden-while-pinned").toEqual(
          false,
        );
      } else if (isOverflowing && !atBottom) {
        expect(snap.jumpToLatestVisible, "jump-shown-when-scrolled-up").toEqual(
          true,
        );
      }
    }
  },
});
