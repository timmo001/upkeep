/**
 * A Tear model of the push notifier's diff: seeded sequences of prompts, needs,
 * tasks, sessions and paired Inbox threads appearing and changing between
 * passes. It checks that the first pass says nothing, that a pass repeated on
 * the same state says nothing, that each change is told exactly once and as
 * the right kind (urgent with the right buttons, or a Live Update that starts,
 * updates when its words change and ends), and that permission threads,
 * untitled sessions and coordinators never add a second or empty one.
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
  diff,
  emptySeen,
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
  | { op: "need"; n: number; kind: Domain.NeedsYou["kind"] }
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
  | { op: "tick" };

interface Expect {
  readonly kind: "urgent" | "live" | "done";
  readonly id: string;
  readonly actions?: Array<string>;
}

interface TaskModel {
  state: TaskState;
  summary: string | null;
  stamp: number;
  notified: number;
  live: boolean;
  liveSummary: string | null;
}

interface SessionModel {
  state: SessionState;
  titled: boolean;
  coordinator: boolean;
  stamp: number;
  notified: number;
  live: boolean;
}

interface State {
  seq: number;
  seeded: boolean;
  prompts: Array<{ n: number; savesAlways: boolean }>;
  needs: Array<{ n: number; kind: Domain.NeedsYou["kind"] }>;
  inbox: Array<{ n: number; variant: Variant; permission: boolean }>;
  covered: Array<number>;
  tasks: Record<string, TaskModel>;
  sessions: Record<string, SessionModel>;
  expected: Array<Array<Expect>>;
}

const machine = "m";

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

const snapshotOf = (app: App): Snapshot => ({
  needs: [...app.prompts, ...app.needs],
  tasks: [...app.tasks.values()],
  sessions: [...app.sessions.values()],
  offline: new Set(),
  waiting: app.waiting,
});

const Reply = Schema.Struct({
  sends: Schema.Array(
    Schema.Struct({
      payload: PushPayload,
      urgency: Schema.Literals(["high", "normal"]),
    }),
  ),
  again: Schema.Number,
});

const decodeReply = Schema.decodeUnknownOption(Reply);

const pushHost = host<App, Act, unknown, object>({
  open: async () => ({
    seen: emptySeen,
    seeded: false,
    prompts: [],
    needs: [],
    tasks: new Map(),
    sessions: new Map(),
    waiting: [],
  }),
  act: async (app, a) => {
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
      case "need":
        app.needs.push({
          kind: a.kind,
          title: `Need ${a.n}`,
          path: `p${a.n}`,
          at: a.n,
        });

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
            pairing: "ibx_1",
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

export default test<Act, State, { push: typeof pushHost }>({
  id: "push-notifier",
  maxSteps: 40,
  concurrency: 2,
  hosts: { push: pushHost },
  state: () => ({
    seq: 1,
    seeded: false,
    prompts: [],
    needs: [],
    inbox: [],
    covered: [],
    tasks: {},
    sessions: {},
    expected: [],
  }),
  choices(w): Array<Choice<Act>> {
    const n = w.state.seq;
    const stamp = w.state.seq;

    return [
      choice<Act>({ op: "tick" }, 4),
      choice<Act>({ op: "prompt", n, savesAlways: true, covers: null }, 1),
      choice<Act>({ op: "prompt", n, savesAlways: false, covers: null }, 1),
      choice<Act>({ op: "prompt", n, savesAlways: true, covers: 1 }, 1),
      ...(["needs", "skill-change", "proposal", "release"] as const).map(
        (kind) => choice<Act>({ op: "need", n, kind }, 1),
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
    ];
  },
  act(w, a) {
    const s = w.state;

    s.seq += 1;

    switch (a.op) {
      case "prompt":
        if (s.prompts.some((each) => each.n === a.n)) break;

        s.prompts.push({ n: a.n, savesAlways: a.savesAlways });

        if (a.covers !== null) s.covered.push(a.covers);

        break;
      case "need":
        s.needs.push({ n: a.n, kind: a.kind });
        break;
      case "inbox":
        if (s.inbox.some((each) => each.n === a.n)) break;

        s.inbox.push({ n: a.n, variant: a.variant, permission: a.permission });
        break;
      case "task": {
        const before = s.tasks[a.n];

        s.tasks[a.n] = {
          state: a.state,
          summary: a.summary,
          stamp: a.stamp,
          notified: before?.notified ?? 0,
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
          notified: before?.notified ?? 0,
          live: before?.live ?? false,
        };

        break;
      }

      case "tick": {
        const expected: Array<Expect> = [];

        if (!s.seeded) {
          // The first look only learns what's there
          for (const task of Object.values(s.tasks)) {
            task.notified = task.stamp;
            task.live = task.state === "working";
            task.liveSummary = task.summary;
          }

          for (const [key, session] of Object.entries(s.sessions)) {
            const covered = s.covered.includes(Number(key));

            if (session.state === "blocked" && session.titled && !covered)
              session.notified = session.stamp;

            session.live =
              session.state === "working" &&
              session.titled &&
              !session.coordinator;
          }
        } else {
          for (const prompt of s.prompts)
            expected.push({
              kind: "urgent",
              id: `prompt:${machine}:pr${prompt.n}`,
              actions: prompt.savesAlways
                ? ["Allow", "Always", "Reject"]
                : ["Allow", "Reject"],
            });

          for (const need of s.needs)
            expected.push({
              kind: "urgent",
              id: `needs:${need.kind}:p${need.n}`,
            });

          for (const thread of s.inbox)
            if (!thread.permission)
              expected.push({
                kind: "urgent",
                id: `inbox:ibx_1:th${thread.n}`,
                actions: buttonsFor[thread.variant],
              });

          for (const [key, task] of Object.entries(s.tasks)) {
            if (task.state === "needs-you" && task.stamp !== task.notified)
              expected.push({ kind: "urgent", id: `task:t${key}` });

            if (task.state === "needs-you") task.notified = task.stamp;

            if (task.state === "working") {
              if (!task.live || task.liveSummary !== task.summary)
                expected.push({ kind: "live", id: `task:t${key}` });

              task.live = true;
              task.liveSummary = task.summary;
            } else if (task.live) {
              expected.push({ kind: "done", id: `task:t${key}` });
              task.live = false;
            }
          }

          for (const [key, session] of Object.entries(s.sessions)) {
            const covered = s.covered.includes(Number(key));

            if (
              session.state === "blocked" &&
              session.titled &&
              !covered &&
              session.stamp !== session.notified
            ) {
              expected.push({
                kind: "urgent",
                id: `blocked:${machine}:s${key}`,
              });
              session.notified = session.stamp;
            }

            const live =
              session.state === "working" &&
              session.titled &&
              !session.coordinator;

            if (live && !session.live)
              expected.push({ kind: "live", id: `worker:${machine}:s${key}` });

            if (!live && session.live)
              expected.push({ kind: "done", id: `worker:${machine}:s${key}` });

            session.live = live;
          }
        }

        s.seeded = true;
        s.expected.push(expected);
        s.prompts = [];
        s.needs = [];
        s.inbox = [];
        break;
      }
    }

    w.hosts.push.send(a);
  },
  reply(w, sent, raw) {
    if (sent.action.op !== "tick") return;

    const reply = Option.getOrThrow(decodeReply(raw));
    const left = [...reply.sends];

    expect(reply.again, "repeated-pass-says-nothing").toEqual(0);

    for (const send of reply.sends) {
      const { ongoing } = send.payload;

      if (ongoing === undefined) {
        assert(send.urgency === "high", "urgent-is-high", send.payload.title);
        assert(
          send.payload.title.trim() !== "",
          "urgent-has-context",
          JSON.stringify(send.payload),
        );
        assert(
          (send.payload.actions?.length ?? 0) <= 3,
          "at-most-three-buttons",
          JSON.stringify(send.payload),
        );
      } else {
        assert(send.urgency === "normal", "live-is-normal", ongoing.id);
        assert(
          /^(task|worker):/.test(ongoing.id) &&
            !send.payload.title.startsWith("Permission prompts"),
          "live-only-for-tasks-and-workers",
          ongoing.id,
        );

        if (ongoing.done === true)
          assert(ongoing.cancel === true, "ended-is-cancelled", ongoing.id);
      }
    }

    for (const want of w.state.expected.shift() ?? []) {
      const at = left.findIndex(({ payload, urgency }) => {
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

      if (want.actions !== undefined)
        expect(
          (send?.payload.actions ?? []).map((action) => action.title),
          `buttons-of-${want.id}`,
        ).toEqual(want.actions);
    }

    assert(
      left.length === 0,
      "nothing-else-is-told",
      JSON.stringify(left.map((send) => send.payload)),
    );
  },
});
