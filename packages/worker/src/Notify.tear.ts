/**
 * A Tear model of notification deduplication (`Notify.collector`):
 * coordinator tasks moving into and out of `needs-you`, Plannotator Inbox
 * threads waiting on the person with new messages, and transient source
 * failures. Checks that the first read after startup stays quiet, unchanged
 * items never fire twice, newly arrived `needs-you` tasks and new Inbox
 * messages always fire once, and a transient source error doesn't reset seen
 * state or cause duplicate alerts.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { Api, Domain } from "@upkeep/api";
import { Effect, Option, Schema } from "effect";
import { collector, type Told } from "./Notify";

type TaskKey = "t1" | "t2";

type ThreadKey = "th1" | "th2";

type Act =
  | { op: "setTask"; id: TaskKey; state: Domain.TaskState }
  | { op: "setThread"; id: ThreadKey; waiting: boolean; bumpLastAt: boolean }
  | { op: "failTasks"; fail: boolean }
  | { op: "failInbox"; fail: boolean }
  | { op: "poll" };

interface Reply {
  readonly told: ReadonlyArray<string>;
}

const decodeReply = Schema.decodeUnknownOption(
  Schema.Struct({ told: Schema.Array(Schema.String) }),
);

interface App {
  readonly poll: Effect.Effect<ReadonlyArray<Told>>;
  readonly tasks: Map<TaskKey, Domain.TaskState>;
  readonly threads: Map<ThreadKey, { waiting: boolean; lastAt: number }>;
  failTasks: boolean;
  failInbox: boolean;
  polls: number;
  lastTold: ReadonlyArray<string>;
}

interface Snap {
  readonly polls: number;
  readonly failTasks: boolean;
  readonly failInbox: boolean;
  readonly needsYouTasks: ReadonlyArray<string>;
  readonly waitingInboxKeys: ReadonlyArray<string>;
  readonly lastTold: ReadonlyArray<string>;
}

interface State {
  readonly tasksSeeded: boolean;
  readonly inboxSeeded: boolean;
  readonly prevTaskKeys: ReadonlyArray<string>;
  readonly prevInboxKeys: ReadonlyArray<string>;
}

const emptyAttention: Domain.Attention = {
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
};

const openNotify = async (): Promise<App> => {
  const tasks = new Map<TaskKey, Domain.TaskState>([
    ["t1", "working"],
    ["t2", "working"],
  ]);

  const threads = new Map<ThreadKey, { waiting: boolean; lastAt: number }>([
    ["th1", { waiting: false, lastAt: 1 }],
    ["th2", { waiting: false, lastAt: 1 }],
  ]);

  const state = { failTasks: false, failInbox: false };

  const poll = await Effect.runPromise(
    collector({
      status: Effect.sync(() => ({ needs: [] })),
      attention: Effect.sync(() => emptyAttention),
      tasks: Effect.suspend(() =>
        state.failTasks
          ? Effect.fail(new Error("tasks offline"))
          : Effect.succeed(
              [...tasks.entries()].map(([id, taskState]): Domain.Task => ({
                id,
                title: `Task ${id}`,
                state: taskState,
                summary: null,
                links: [],
                createdAt: 1,
                updatedAt: 1,
                endedAt:
                  taskState === "done" || taskState === "failed" ? 2 : null,
              })),
            ),
      ),
      inboxWaiting: Effect.suspend(() =>
        state.failInbox
          ? Effect.fail(new Error("inbox offline"))
          : Effect.succeed(
              [...threads.entries()].flatMap(
                ([id, entry]): ReadonlyArray<Api.InboxWaiting> =>
                  entry.waiting
                    ? [
                        {
                          pairing: "ibx_1",
                          thread: id,
                          subject: `Thread ${id}`,
                          project: null,
                          preview: null,
                          lastAt: entry.lastAt,
                        },
                      ]
                    : [],
              ),
            ),
      ),
    }),
  );

  return {
    poll,
    tasks,
    threads,
    get failTasks() {
      return state.failTasks;
    },
    set failTasks(value: boolean) {
      state.failTasks = value;
    },
    get failInbox() {
      return state.failInbox;
    },
    set failInbox(value: boolean) {
      state.failInbox = value;
    },
    polls: 0,
    lastTold: [],
  };
};

const notify = host<App, Act, Reply, Snap>({
  open: () => openNotify(),
  act: async (app, a) => {
    switch (a.op) {
      case "setTask":
        app.tasks.set(a.id, a.state);

        return { told: [] };

      case "setThread": {
        const current = app.threads.get(a.id) ?? { waiting: false, lastAt: 1 };

        app.threads.set(a.id, {
          waiting: a.waiting,
          lastAt: a.bumpLastAt ? current.lastAt + 1 : current.lastAt,
        });

        return { told: [] };
      }

      case "failTasks":
        app.failTasks = a.fail;

        return { told: [] };

      case "failInbox":
        app.failInbox = a.fail;

        return { told: [] };

      case "poll": {
        const told = await Effect.runPromise(app.poll);

        app.polls += 1;
        app.lastTold = told.map((item) => item.key);

        return { told: app.lastTold };
      }
    }
  },
  observe: (app) => ({
    polls: app.polls,
    failTasks: app.failTasks,
    failInbox: app.failInbox,
    needsYouTasks: app.tasks
      .entries()
      .filter(([, taskState]) => taskState === "needs-you")
      .map(([id]) => `task:${id}`)
      .toArray()
      .toSorted(),
    waitingInboxKeys: app.threads
      .entries()
      .filter(([, entry]) => entry.waiting)
      .map(([id, entry]) => `inbox:ibx_1:${id}:${entry.lastAt}`)
      .toArray()
      .toSorted(),
    lastTold: app.lastTold,
  }),
});

export default test<Act, State, { notify: typeof notify }>({
  id: "notify-dedupe",
  maxSteps: 16,
  hosts: { notify },
  state: () => ({
    tasksSeeded: false,
    inboxSeeded: false,
    prevTaskKeys: [],
    prevInboxKeys: [],
  }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "setTask", id: "t1", state: "needs-you" }, 2),
      choice<Act>({ op: "setTask", id: "t1", state: "working" }),
      choice<Act>({ op: "setTask", id: "t2", state: "needs-you" }),
      choice<Act>({ op: "setTask", id: "t2", state: "done" }),
      choice<Act>(
        { op: "setThread", id: "th1", waiting: true, bumpLastAt: false },
        2,
      ),
      choice<Act>(
        { op: "setThread", id: "th1", waiting: true, bumpLastAt: true },
        2,
      ),
      choice<Act>({
        op: "setThread",
        id: "th1",
        waiting: false,
        bumpLastAt: false,
      }),
      choice<Act>({
        op: "setThread",
        id: "th2",
        waiting: true,
        bumpLastAt: true,
      }),
      choice<Act>({ op: "failTasks", fail: true }),
      choice<Act>({ op: "failTasks", fail: false }),
      choice<Act>({ op: "failInbox", fail: true }),
      choice<Act>({ op: "failInbox", fail: false }),
      choice<Act>({ op: "poll" }, 4),
    ];
  },
  act(w, a) {
    w.hosts.notify.send(a);
  },
  reply(w, sent, reply) {
    if (sent.action.op !== "poll") return;

    const parsed = decodeReply(reply);

    if (Option.isNone(parsed)) return;

    const told = parsed.value.told;
    const snap = w.snapshots.notify;

    // Every emitted key is unique in a single poll
    expect(told.length, "unique-per-poll").toEqual(new Set(told).size);

    const taskAlerts = told.filter((key) => key.startsWith("task:")).toSorted();

    const inboxAlerts = told
      .filter((key) => key.startsWith("inbox:"))
      .toSorted();

    if (!snap.failTasks) {
      if (!w.state.tasksSeeded) {
        // First successful read only records what's there; no restart spam
        expect(taskAlerts, "first-task-poll-quiet").toEqual([]);
      } else {
        const expected = snap.needsYouTasks.filter(
          (key) => !w.state.prevTaskKeys.includes(key),
        );

        expect(taskAlerts, "exact-new-task-alerts").toEqual(expected);
      }

      w.state = {
        ...w.state,
        tasksSeeded: true,
        prevTaskKeys: snap.needsYouTasks,
      };
    } else {
      assert(
        taskAlerts.length === 0,
        "no-task-alerts-when-failing",
        `emitted task alerts while tasks endpoint failed: ${JSON.stringify(taskAlerts)}`,
      );
    }

    if (!snap.failInbox) {
      if (!w.state.inboxSeeded) {
        expect(inboxAlerts, "first-inbox-poll-quiet").toEqual([]);
      } else {
        const expected = snap.waitingInboxKeys.filter(
          (key) => !w.state.prevInboxKeys.includes(key),
        );

        expect(inboxAlerts, "exact-new-inbox-alerts").toEqual(expected);
      }

      w.state = {
        ...w.state,
        inboxSeeded: true,
        prevInboxKeys: snap.waitingInboxKeys,
      };
    } else {
      assert(
        inboxAlerts.length === 0,
        "no-inbox-alerts-when-failing",
        `emitted inbox alerts while inbox endpoint failed: ${JSON.stringify(inboxAlerts)}`,
      );
    }
  },
  check() {},
});
