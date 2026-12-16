/**
 * A Tear model of the push notifier's diff: seeded sequences of prompts, needs,
 * tasks, sessions and paired Inbox threads appearing, changing and going
 * between passes, with the machine going offline, the Inbox not answering and
 * the server restarting from what it kept. It checks that the first pass says
 * nothing, that a pass repeated on the same state says nothing, that each
 * change is told exactly once and as the right kind (urgent with the right
 * buttons, or a Live Update that starts, updates when its words change and
 * ends), that every urgent notification whose item has gone is taken back in
 * one push, even after a restart, and that nothing still there, or about a
 * machine or Inbox that couldn't be asked, is taken back.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { PushPayload } from "@timmo001/groundwork-pwa/push";
import type { Api, Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import {
  decodeSeen,
  diff,
  emptySeen,
  encodeSeen,
  type Outgoing,
  type Seen,
  seed,
  type Snapshot,
  type WaitingThread,
} from "./PushNotifier";

const variants = [
  "single2",
  "single3",
  "single4",
  "text",
  "plain",
  "multi",
  "picture",
  "twoQuestions",
] as const;

type Variant = (typeof variants)[number];

type TaskState = Domain.TaskState;

type SessionState = Api.ChatSessionState;

const taskStates: ReadonlyArray<TaskState> = [
  "working",
  "needs-you",
  "done",
  "failed",
];

const sessionStates: ReadonlyArray<SessionState> = [
  "working",
  "blocked",
  "idle",
  "finished",
];

type Act =
  | { op: "prompt"; n: number; savesAlways: boolean; covers: number | null }
  | { op: "answer-prompt"; n: number }
  | { op: "need"; n: number; kind: Domain.NeedsYou["kind"] }
  | { op: "settle-need"; n: number }
  | {
      op: "task";
      n: number;
      state: TaskState;
      summary: string | null;
      stamp: number;
    }
  | {
      op: "session";
      n: number;
      state: SessionState;
      titled: boolean;
      coordinator: boolean;
      stamp: number;
    }
  | { op: "inbox"; n: number; variant: Variant; permission: boolean }
  | { op: "inbox-message"; n: number; stamp: number }
  | { op: "inbox-answered"; n: number }
  | { op: "offline"; offline: boolean }
  | { op: "unanswered"; unanswered: boolean }
  | { op: "restart" }
  | { op: "tick" };

interface Expect {
  readonly kind: "urgent" | "live" | "done";
  readonly id: string;
  readonly actions?: Array<string>;
}

interface Expected {
  readonly sends: Array<Expect>;
  /** The tags taken back, sorted. */
  readonly close: Array<string>;
  /** The tags that stay up, which nothing may take back. */
  readonly up: Array<string>;
}

interface TaskModel {
  state: TaskState;
  summary: string | null;
  stamp: number;
  live: boolean;
  liveSummary: string | null;
}

interface SessionModel {
  state: SessionState;
  titled: boolean;
  coordinator: boolean;
  stamp: number;
  live: boolean;
}

interface InboxModel {
  n: number;
  variant: Variant;
  permission: boolean;
  lastAt: number;
}

interface State {
  seq: number;
  seeded: boolean;
  offline: boolean;
  unanswered: boolean;
  prompts: Array<{ n: number; savesAlways: boolean; covers: number | null }>;
  needs: Array<{ n: number; kind: Domain.NeedsYou["kind"] }>;
  inbox: Array<InboxModel>;
  tasks: Record<string, TaskModel>;
  sessions: Record<string, SessionModel>;
  /** What's up on the phone: each urgent tag and the key it was sent for. */
  shown: Record<string, string>;
  expected: Array<Expected>;
}

const machine = "m";
const pairing = "ibx_1";

const labels = ["A", "B", "C", "D"];

/** The buttons each kind of question gets. */
const buttonsFor: Record<Variant, Array<string>> = {
  single2: ["A", "B", "Reply"],
  single3: ["A", "B", "C"],
  single4: [],
  text: ["Reply"],
  plain: ["Reply"],
  multi: [],
  picture: [],
  twoQuestions: [],
};

const question = (
  key: string,
  kind: string,
  choices: ReadonlyArray<Schema.Json>,
) => ({
  key,
  kind,
  prompt: `Question ${key}`,
  state: "open",
  message_id: "msg_1",
  choices,
});

const plainChoices = (count: number) =>
  labels.slice(0, count).map((label) => ({ label }));

const threadFor = (variant: Variant): Snapshot["waiting"][number]["thread"] => {
  const questions = (() => {
    switch (variant) {
      case "single2":
        return [question("q1", "single", plainChoices(2))];
      case "single3":
        return [question("q1", "single", plainChoices(3))];
      case "single4":
        return [question("q1", "single", plainChoices(4))];
      case "text":
        return [question("q1", "text", [])];
      case "multi":
        return [question("q1", "multi", plainChoices(2))];
      case "picture":
        return [
          question("q1", "single", [
            { label: "A", image: "a.png" },
            { label: "B", image: "b.png" },
          ]),
        ];
      case "twoQuestions":
        return [
          question("q1", "single", plainChoices(2)),
          question("q2", "text", []),
        ];
      case "plain":
        return [];
    }
  })();

  return { thread: { messages: [{ id: "msg_1", questions }] } };
};

interface App {
  seen: Seen;
  seeded: boolean;
  offline: boolean;
  unanswered: boolean;
  prompts: Array<Domain.NeedsYou>;
  needs: Array<Domain.NeedsYou>;
  tasks: Map<number, Domain.Task>;
  sessions: Map<number, Api.ChatSessionSummary>;
  waiting: Array<WaitingThread>;
}

const taskFor = (
  n: number,
  state: TaskState,
  summary: string | null,
  stamp: number,
): Domain.Task => ({
  id: `t${n}`,
  title: `Task ${n}`,
  state,
  summary,
  links: [],
  createdAt: n,
  updatedAt: stamp,
  endedAt: null,
});

const sessionFor = (
  n: number,
  state: SessionState,
  titled: boolean,
  coordinator: boolean,
  stamp: number,
): Api.ChatSessionSummary => ({
  id: `s${n}`,
  machine,
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: titled ? `Session ${n}` : "  ",
  agent: null,
  directory: null,
  branch: null,
  projectID: null,
  project: null,
  repo: "owner/repo",
  state,
  stateSince: stamp,
  working: state === "working",
  archived: false,
  isCoordinator: coordinator,
  modelName: null,
  createdAt: n,
  updatedAt: stamp,
  costUsd: null,
  messageCount: null,
  context: {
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
  },
});

// A machine that's offline lists no sessions, and an Inbox that doesn't
// answer no threads, as the server reads them
const snapshotOf = (app: App): Snapshot => ({
  needs: [...app.prompts, ...app.needs],
  tasks: [...app.tasks.values()],
  sessions: app.offline ? [] : [...app.sessions.values()],
  offline: new Set(app.offline ? [machine] : []),
  waiting: app.unanswered ? [] : app.waiting,
  unanswered: new Set(app.unanswered ? [pairing] : []),
});

const Close = Schema.Struct({ close: Schema.Array(Schema.String) });

const Reply = Schema.Struct({
  sends: Schema.Array(
    Schema.Struct({
      payload: Schema.Union([Close, PushPayload]),
      urgency: Schema.Literals(["high", "normal"]),
    }),
  ),
  again: Schema.Number,
});

const decodeReply = Schema.decodeUnknownOption(Reply);

const isClose = Schema.is(Close);

const pushHost = host<App, Act, unknown, object>({
  open: async () => ({
    seen: emptySeen,
    seeded: false,
    offline: false,
    unanswered: false,
    prompts: [],
    needs: [],
    tasks: new Map(),
    sessions: new Map(),
    waiting: [],
  }),
  act: async (app, a) => {
    // Acts run two at a time can carry the same number, and the first wins
    switch (a.op) {
      case "prompt":
        if (app.prompts.some((each) => each.prompt?.id === `pr${a.n}`))
          return {};

        app.prompts.push({
          kind: "needs",
          title: `Permission ${a.n}`,
          path: `runs/pr${a.n}`,
          at: a.n,
          prompt: {
            worker: machine,
            id: `pr${a.n}`,
            session: a.covers === null ? `ps${a.n}` : `s${a.covers}`,
            title: `Prompt ${a.n}`,
            directory: "/work",
            action: "bash",
            resources: ["ls"],
            reason: null,
            command: a.n % 2 === 0 ? "ls -la" : null,
            where: null,
            exposure: null,
            reach: null,
            savesAlways: a.savesAlways,
          },
        });

        return {};
      case "answer-prompt":
        app.prompts = app.prompts.filter(
          (each) => each.prompt?.id !== `pr${a.n}`,
        );

        return {};
      case "need":
        if (app.needs.some((each) => each.path === `p${a.n}`)) return {};

        app.needs.push({
          kind: a.kind,
          title: `Need ${a.n}`,
          path: `p${a.n}`,
          at: a.n,
        });

        return {};
      case "settle-need":
        app.needs = app.needs.filter((each) => each.path !== `p${a.n}`);

        return {};
      case "task":
        app.tasks.set(a.n, taskFor(a.n, a.state, a.summary, a.stamp));

        return {};
      case "session":
        app.sessions.set(
          a.n,
          sessionFor(a.n, a.state, a.titled, a.coordinator, a.stamp),
        );

        return {};
      case "inbox":
        if (app.waiting.some((each) => each.item.thread === `th${a.n}`))
          return {};

        app.waiting.push({
          item: {
            pairing,
            thread: `th${a.n}`,
            subject: a.permission
              ? `Permission prompts: ${a.n}`
              : `Thread ${a.n}`,
            project: null,
            preview: "A preview",
            lastAt: a.n,
          },
          thread: threadFor(a.variant),
        });

        return {};
      case "inbox-message":
        app.waiting = app.waiting.map((each) =>
          each.item.thread === `th${a.n}`
            ? {
                item: {
                  pairing: each.item.pairing,
                  thread: each.item.thread,
                  subject: each.item.subject,
                  project: each.item.project,
                  preview: each.item.preview,
                  lastAt: a.stamp,
                },
                thread: each.thread,
              }
            : each,
        );

        return {};
      case "inbox-answered":
        app.waiting = app.waiting.filter(
          (each) => each.item.thread !== `th${a.n}`,
        );

        return {};
      case "offline":
        app.offline = a.offline;

        return {};
      case "unanswered":
        app.unanswered = a.unanswered;

        return {};
      case "restart":
        // A new server has only what the store kept
        if (app.seeded)
          app.seen = Option.getOrThrow(decodeSeen(encodeSeen(app.seen)));

        return {};
      case "tick": {
        const snapshot = snapshotOf(app);

        if (!app.seeded) {
          app.seen = seed(snapshot);
          app.seeded = true;

          return { sends: [], again: 0 };
        }

        const first = diff(app.seen, snapshot);
        const second = diff(first.seen, snapshot);

        app.seen = second.seen;

        return {
          sends: first.sends satisfies ReadonlyArray<Outgoing>,
          again: second.sends.length,
        };
      }
    }
  },
  observe: async () => ({}),
  close: async () => {},
});

/** Each urgent item the next pass sees, by tag, with its key and buttons. */
const urgentNow = (s: State) => {
  const now = new Map<string, { key: string; actions?: Array<string> }>();

  for (const prompt of s.prompts)
    now.set(`prompt:${machine}:pr${prompt.n}`, {
      key: `prompt:${machine}:pr${prompt.n}`,
      actions: prompt.savesAlways
        ? ["Allow", "Always", "Reject"]
        : ["Allow", "Reject"],
    });

  for (const need of s.needs)
    now.set(`needs:${need.kind}:p${need.n}`, {
      key: `needs:${need.kind}:p${need.n}:${need.n}`,
    });

  for (const [key, task] of Object.entries(s.tasks))
    if (task.state === "needs-you")
      now.set(`task:t${key}`, { key: `task:t${key}:${task.stamp}` });

  if (!s.offline)
    for (const [key, session] of Object.entries(s.sessions)) {
      const covered = s.prompts.some((prompt) => prompt.covers === Number(key));

      if (session.state === "blocked" && session.titled && !covered)
        now.set(`blocked:${machine}:s${key}`, {
          key: `blocked:${machine}:s${key}:${session.stamp}`,
        });
    }

  if (!s.unanswered)
    for (const thread of s.inbox)
      if (!thread.permission)
        now.set(`inbox:${pairing}:th${thread.n}`, {
          key: `inbox:${pairing}:th${thread.n}:${thread.lastAt}`,
          actions: buttonsFor[thread.variant],
        });

  return now;
};

/** Whether a tag is about the machine or Inbox that can't be asked now. */
const quiet = (s: State, tag: string) =>
  (s.offline && tag.startsWith(`blocked:${machine}:`)) ||
  (s.unanswered && tag.startsWith(`inbox:${pairing}:`));

export default test<Act, State, { push: typeof pushHost }>({
  id: "push-notifier",
  maxSteps: 40,
  concurrency: 2,
  hosts: { push: pushHost },
  state: () => ({
    seq: 1,
    seeded: false,
    offline: false,
    unanswered: false,
    prompts: [],
    needs: [],
    inbox: [],
    tasks: {},
    sessions: {},
    shown: {},
    expected: [],
  }),
  choices(w): Array<Choice<Act>> {
    const s = w.state;
    const n = s.seq;
    const stamp = s.seq;

    return [
      choice<Act>({ op: "tick" }, 4),
      choice<Act>({ op: "restart" }, 1),
      choice<Act>({ op: "offline", offline: !s.offline }, 1),
      choice<Act>({ op: "unanswered", unanswered: !s.unanswered }, 1),
      choice<Act>({ op: "prompt", n, savesAlways: true, covers: null }, 1),
      choice<Act>({ op: "prompt", n, savesAlways: false, covers: null }, 1),
      choice<Act>({ op: "prompt", n, savesAlways: true, covers: 1 }, 1),
      ...s.prompts.map((prompt) =>
        choice<Act>({ op: "answer-prompt", n: prompt.n }, 2),
      ),
      ...(["needs", "skill-change", "proposal", "release"] as const).map(
        (kind) => choice<Act>({ op: "need", n, kind }, 1),
      ),
      ...s.needs.map((need) =>
        choice<Act>({ op: "settle-need", n: need.n }, 2),
      ),
      ...[1, 2, 3].flatMap((task) =>
        taskStates.flatMap((state) =>
          [null, "a", "b"].map((summary) =>
            choice<Act>({ op: "task", n: task, state, summary, stamp }, 1),
          ),
        ),
      ),
      ...[1, 2, 3, 4].flatMap((session) =>
        sessionStates.flatMap((state) =>
          [
            { titled: true, coordinator: false },
            { titled: false, coordinator: false },
            { titled: true, coordinator: true },
          ].map(({ titled, coordinator }) =>
            choice<Act>(
              { op: "session", n: session, state, titled, coordinator, stamp },
              session === 1 ? 2 : 1,
            ),
          ),
        ),
      ),
      ...variants.flatMap((variant) => [
        choice<Act>({ op: "inbox", n, variant, permission: false }, 1),
        choice<Act>({ op: "inbox", n, variant, permission: true }, 1),
      ]),
      ...s.inbox.flatMap((thread) => [
        choice<Act>({ op: "inbox-message", n: thread.n, stamp }, 2),
        choice<Act>({ op: "inbox-answered", n: thread.n }, 2),
      ]),
    ];
  },
  act(w, a) {
    const s = w.state;

    s.seq += 1;

    switch (a.op) {
      case "prompt":
        if (s.prompts.some((each) => each.n === a.n)) break;

        s.prompts.push({
          n: a.n,
          savesAlways: a.savesAlways,
          covers: a.covers,
        });
        break;
      case "answer-prompt":
        s.prompts = s.prompts.filter((each) => each.n !== a.n);
        break;
      case "need":
        if (s.needs.some((each) => each.n === a.n)) break;

        s.needs.push({ n: a.n, kind: a.kind });
        break;
      case "settle-need":
        s.needs = s.needs.filter((each) => each.n !== a.n);
        break;
      case "inbox":
        if (s.inbox.some((each) => each.n === a.n)) break;

        s.inbox.push({
          n: a.n,
          variant: a.variant,
          permission: a.permission,
          lastAt: a.n,
        });
        break;
      case "inbox-message":
        for (const thread of s.inbox)
          if (thread.n === a.n) thread.lastAt = a.stamp;

        break;
      case "inbox-answered":
        s.inbox = s.inbox.filter((each) => each.n !== a.n);
        break;
      case "offline":
        s.offline = a.offline;
        break;
      case "unanswered":
        s.unanswered = a.unanswered;
        break;
      case "restart":
        break;
      case "task": {
        const before = s.tasks[a.n];

        s.tasks[a.n] = {
          state: a.state,
          summary: a.summary,
          stamp: a.stamp,
          live: before?.live ?? false,
          liveSummary: before?.liveSummary ?? null,
        };

        break;
      }

      case "session": {
        const before = s.sessions[a.n];

        s.sessions[a.n] = {
          state: a.state,
          titled: a.titled,
          coordinator: a.coordinator,
          stamp: a.stamp,
          live: before?.live ?? false,
        };

        break;
      }

      case "tick": {
        const sends: Array<Expect> = [];
        const close: Array<string> = [];
        const now = urgentNow(s);
        const shown: Record<string, string> = {};

        for (const [tag, { key, actions }] of now) {
          shown[tag] = key;

          if (s.seeded && s.shown[tag] !== key)
            sends.push({
              kind: "urgent",
              id: tag,
              ...(actions !== undefined && { actions }),
            });
        }

        for (const [tag, key] of Object.entries(s.shown)) {
          if (now.has(tag)) continue;

          if (quiet(s, tag)) shown[tag] = key;
          else close.push(tag);
        }

        s.shown = shown;

        for (const [key, task] of Object.entries(s.tasks)) {
          if (task.state === "working") {
            if (s.seeded && (!task.live || task.liveSummary !== task.summary))
              sends.push({ kind: "live", id: `task:t${key}` });

            task.live = true;
            task.liveSummary = task.summary;
          } else if (task.live) {
            if (s.seeded) sends.push({ kind: "done", id: `task:t${key}` });

            task.live = false;
          }
        }

        // An offline machine's work is neither started nor ended
        if (!s.offline)
          for (const [key, session] of Object.entries(s.sessions)) {
            const live =
              session.state === "working" &&
              session.titled &&
              !session.coordinator;

            if (s.seeded && live && !session.live)
              sends.push({ kind: "live", id: `worker:${machine}:s${key}` });

            if (s.seeded && !live && session.live)
              sends.push({ kind: "done", id: `worker:${machine}:s${key}` });

            session.live = live;
          }

        s.expected.push({
          sends,
          close: close.toSorted(),
          up: Object.keys(shown),
        });
        s.seeded = true;
        break;
      }
    }

    w.hosts.push.send(a);
  },
  reply(w, sent, raw) {
    if (sent.action.op !== "tick") return;

    const reply = Option.getOrThrow(decodeReply(raw));
    const expected = w.state.expected.shift();
    const left = [...reply.sends];

    expect(reply.again, "repeated-pass-says-nothing").toEqual(0);

    const closes = reply.sends.flatMap(({ payload, urgency }) => {
      if (!isClose(payload)) return [];

      assert(
        urgency === "normal",
        "taking-back-is-normal",
        payload.close.join(", "),
      );

      return [payload.close];
    });

    assert(
      closes.length <= 1,
      "taken-back-in-one-push",
      JSON.stringify(closes),
    );

    const closed = (closes[0] ?? []).toSorted();

    for (const tag of closed)
      assert(
        !(expected?.up ?? []).includes(tag),
        "live-stays-up",
        `${tag} taken back while still there`,
      );

    expect(closed, "gone-is-taken-back").toEqual(expected?.close ?? []);

    for (const send of reply.sends) {
      const { payload } = send;

      if (isClose(payload)) continue;

      const { ongoing } = payload;

      if (ongoing === undefined) {
        assert(send.urgency === "high", "urgent-is-high", payload.title);
        assert(
          payload.title.trim() !== "",
          "urgent-has-context",
          JSON.stringify(payload),
        );
        assert(
          (payload.actions?.length ?? 0) <= 3,
          "at-most-three-buttons",
          JSON.stringify(payload),
        );
      } else {
        assert(send.urgency === "normal", "live-is-normal", ongoing.id);
        assert(
          /^(task|worker):/.test(ongoing.id) &&
            !payload.title.startsWith("Permission prompts"),
          "live-only-for-tasks-and-workers",
          ongoing.id,
        );

        if (ongoing.done === true)
          assert(ongoing.cancel === true, "ended-is-cancelled", ongoing.id);
      }
    }

    for (const want of expected?.sends ?? []) {
      const at = left.findIndex(({ payload, urgency }) => {
        if (isClose(payload)) return false;

        const { ongoing } = payload;

        switch (want.kind) {
          case "urgent":
            return (
              ongoing === undefined &&
              urgency === "high" &&
              payload.tag === want.id
            );
          case "live":
            return ongoing?.id === want.id && ongoing.done !== true;
          case "done":
            return (
              ongoing?.id === want.id &&
              ongoing.done === true &&
              ongoing.cancel === true
            );
        }
      });

      assert(
        at >= 0,
        "change-is-told",
        `${want.kind} ${want.id} in ${JSON.stringify(reply.sends)}`,
      );

      const [send] = left.splice(at, 1);

      if (want.actions !== undefined && send !== undefined)
        expect(
          isClose(send.payload)
            ? []
            : (send.payload.actions ?? []).map((action) => action.title),
          `buttons-of-${want.id}`,
        ).toEqual(want.actions);
    }

    const rest = left.filter(({ payload }) => !isClose(payload));

    assert(
      rest.length === 0,
      "nothing-else-is-told",
      JSON.stringify(rest.map((send) => send.payload)),
    );
  },
});
