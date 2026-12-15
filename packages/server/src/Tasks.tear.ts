/**
 * A Tear model of coordinator tasks and their linked worker sessions in the
 * real SQLite store in memory, two calls at a time. It checks that concurrent
 * state transitions keep `endedAt` and the open-only task list in step, that
 * links stay unique per `(kind, ref)`, and that removed tasks never reappear.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import { Effect, Exit, Layer, Predicate } from "effect";
import { Store } from "./Store";
import { openStore, runOn, type StoreApp } from "./tear-store";

type TaskState = Domain.TaskState;

type LinkKind = Domain.TaskLinkKind;

type Act =
  | { op: "add"; title: string; state: TaskState }
  | { op: "edit"; task: number; state: TaskState }
  | {
      op: "link";
      task: number;
      kind: LinkKind;
      ref: string;
      machine: string | null;
    }
  | { op: "unlink"; task: number; kind: LinkKind; ref: string }
  | {
      op: "take";
      task: number;
      kind: "session" | "pane";
      ref: string;
      machine: string | null;
      coordinator: string;
    }
  | { op: "remove"; task: number };

type Reply =
  | { readonly task: number }
  | {
      readonly taken: number;
      readonly movedFrom: ReadonlyArray<number>;
      /** What the call itself answered with, to be checked against what was asked. */
      readonly holds: boolean;
      readonly coordinatorNewest: boolean;
    }
  | { readonly removed: boolean }
  | { readonly error: string };

interface TaskView {
  readonly n: number;
  readonly state: TaskState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly endedAt: number | null;
  readonly links: ReadonlyArray<{
    readonly kind: LinkKind;
    readonly ref: string;
    readonly machine: string | null;
  }>;
}

interface Snap {
  readonly all: ReadonlyArray<TaskView>;
  readonly open: ReadonlyArray<number>;
}

interface State {
  readonly removed: Array<number>;
}

type App = StoreApp<never>;

const nameTask = (app: App, id: string): number => {
  const at = app.ids.indexOf(id);

  if (at !== -1) return at;

  app.ids.push(id);

  return app.ids.length - 1;
};

const taskId = (app: App, n: number): string => app.ids[n] ?? "missing";

const perform = (app: App, a: Act) =>
  Effect.gen(function* () {
    const store = yield* Store;

    switch (a.op) {
      case "add": {
        const added = yield* store.addTask({
          title: a.title,
          state: a.state,
          summary: null,
        });

        return { task: nameTask(app, added.id) };
      }

      case "edit": {
        const updated = yield* store.editTask(taskId(app, a.task), {
          state: a.state,
        });

        return { task: nameTask(app, updated.id) };
      }

      case "link": {
        const updated = yield* store.linkTask(taskId(app, a.task), {
          kind: a.kind,
          ref: a.ref,
          machine: a.machine,
        });

        return { task: nameTask(app, updated.id) };
      }

      case "unlink": {
        const updated = yield* store.unlinkTask(taskId(app, a.task), {
          kind: a.kind,
          ref: a.ref,
        });

        return { task: nameTask(app, updated.id) };
      }

      case "take": {
        const taken = yield* store.takeTask(taskId(app, a.task), {
          link: { kind: a.kind, ref: a.ref, machine: a.machine },
          coordinator: a.coordinator,
        });

        const coordinators = taken.task.links.filter(
          (link) => link.kind === "session" && link.ref === a.coordinator,
        );

        const newest = Math.max(
          ...taken.task.links
            .filter((link) => link.kind === "session")
            .map((link) => link.at),
        );

        return {
          taken: nameTask(app, taken.task.id),
          movedFrom: taken.movedFrom.map((each) => nameTask(app, each.task)),
          holds: taken.task.links.some(
            (link) => link.kind === a.kind && link.ref === a.ref,
          ),
          coordinatorNewest:
            coordinators.length === 1 && coordinators[0]?.at === newest,
        };
      }

      case "remove": {
        yield* store.removeTask(taskId(app, a.task));

        return { removed: true };
      }
    }
  }).pipe(
    Effect.catch((error): Effect.Effect<Reply> =>
      Effect.succeed({ error: error._tag }),
    ),
  );

const viewTasks = async (app: App): Promise<Snap> => {
  const exit = await runOn(
    app,
    Effect.gen(function* () {
      const store = yield* Store;
      const all = yield* store.tasks(true);
      const open = yield* store.tasks(false);

      return { all, open };
    }),
  );

  if (Exit.isFailure(exit)) throw new Error("Couldn't list tasks");

  const sorted = exit.value.all.toSorted((a, b) =>
    a.createdAt === b.createdAt
      ? a.id.localeCompare(b.id)
      : a.createdAt - b.createdAt,
  );

  for (const row of sorted) nameTask(app, row.id);

  return {
    all: sorted.map((row) => ({
      n: nameTask(app, row.id),
      state: row.state,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      endedAt: row.endedAt,
      links: row.links.map((link) => ({
        kind: link.kind,
        ref: link.ref,
        machine: link.machine,
      })),
    })),
    open: exit.value.open
      .map((row) => nameTask(app, row.id))
      .toSorted((a, b) => a - b),
  };
};

const tasks = host<App, Act, Reply, Snap>({
  open: () => openStore(Layer.empty),
  act: async (app, a) => {
    const exit = await runOn(app, perform(app, a));

    return Exit.isSuccess(exit) ? exit.value : { error: "defect" };
  },
  observe: (app) => viewTasks(app),
  close: (app) => app.runtime.dispose(),
});

const endedStates: ReadonlySet<TaskState> = new Set(["done", "failed"]);

const states: ReadonlyArray<TaskState> = [
  "working",
  "needs-you",
  "done",
  "failed",
];

export default test<Act, State, { tasks: typeof tasks }>({
  id: "store-tasks",
  maxSteps: 14,
  concurrency: 2,
  hosts: { tasks },
  state: () => ({ removed: [] }),
  choices(w): Choice<Act>[] {
    const all = w.snapshots.tasks?.all ?? [];

    return [
      choice<Act>({ op: "add", title: "Fix auth", state: "working" }, 2),
      choice<Act>({ op: "add", title: "Ship release", state: "needs-you" }),
      choice<Act>({ op: "add", title: "Already done", state: "done" }),
      ...all.flatMap((task) => [
        ...states
          .values()
          .filter((state) => state !== task.state)
          .map((state) => choice<Act>({ op: "edit", task: task.n, state }, 2))
          .toArray(),
        choice<Act>(
          {
            op: "link",
            task: task.n,
            kind: "session",
            ref: "ses_worker_1",
            machine: null,
          },
          2,
        ),
        choice<Act>({
          op: "link",
          task: task.n,
          kind: "session",
          ref: "ses_worker_2",
          machine: "desktop",
        }),
        choice<Act>({
          op: "link",
          task: task.n,
          kind: "thread",
          ref: "msg_thread_1",
          machine: null,
        }),
        ...task.links.map((link) =>
          choice<Act>({
            op: "unlink",
            task: task.n,
            kind: link.kind,
            ref: link.ref,
          }),
        ),
        choice<Act>(
          {
            op: "take",
            task: task.n,
            kind: "session",
            ref: "ses_worker_1",
            machine: null,
            coordinator: "ses_coord_1",
          },
          2,
        ),
        choice<Act>({
          op: "take",
          task: task.n,
          kind: "pane",
          ref: "w1:p2",
          machine: "desktop",
          coordinator: "ses_coord_2",
        }),
        choice<Act>({ op: "remove", task: task.n }),
      ]),
    ];
  },
  act(w, a) {
    w.hosts.tasks.send(a);
  },
  reply(w, sent, reply) {
    if (Predicate.isObject(reply) && "taken" in reply) {
      // Taking on links what was asked and leaves the coordinator as the newest session link
      assert(
        reply.holds === true && reply.coordinatorNewest === true,
        "take-links-it-and-the-coordinator",
        `take on task ${String(reply.taken)} answered ${JSON.stringify(reply)}`,
      );

      assert(
        !Array.isArray(reply.movedFrom) ||
          !reply.movedFrom.includes(reply.taken),
        "take-moves-from-other-tasks-only",
        `task ${String(reply.taken)} was moved from itself`,
      );
    }

    if (
      sent.action.op === "remove" &&
      Predicate.isObject(reply) &&
      "removed" in reply &&
      reply.removed === true &&
      !w.state.removed.includes(sent.action.task)
    ) {
      w.state.removed.push(sent.action.task);
    }
  },
  check(w) {
    const { all, open } = w.snapshots.tasks;

    // Open-only list matches every task whose state is not done or failed
    const expectedOpen = all
      .values()
      .filter((task) => !endedStates.has(task.state))
      .map((task) => task.n)
      .toArray()
      .toSorted((a, b) => a - b);

    expect(open, "open-list-matches-state").toEqual(expectedOpen);

    for (const task of all) {
      // Removed tasks never come back
      assert(
        !w.state.removed.includes(task.n),
        "no-ghost-removed-tasks",
        `removed task ${task.n} reappeared`,
      );

      // endedAt is set iff the task is in an ended state
      const shouldHaveEnded = endedStates.has(task.state);

      assert(
        (task.endedAt !== null) === shouldHaveEnded,
        "ended-at-matches-state",
        `task ${task.n} is ${task.state} with endedAt=${String(task.endedAt)}`,
      );

      // updatedAt never precedes createdAt
      assert(
        task.updatedAt >= task.createdAt,
        "updated-at-not-before-created",
        `task ${task.n} has updatedAt=${task.updatedAt} < createdAt=${task.createdAt}`,
      );

      // Links are unique per (kind, ref) on a task
      const linkKeys = task.links.map((link) => `${link.kind}:${link.ref}`);

      expect(linkKeys.length, "unique-links-per-task").toEqual(
        new Set(linkKeys).size,
      );
    }
  },
});
