/**
 * A Tear model of `captureTask` against the real SQLite `Store` and a stand-in
 * coordinator `Chat` that can go offline and come back under concurrent rounds.
 * Proves that every succeeded capture leaves a linked working task with a
 * bounded title and delivered prompt, and every `ChatUnavailable` failure
 * rolls back cleanly with zero orphaned tasks.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Api } from "@upkeep/api";
import { Effect, Exit, Layer, Option, Schema } from "effect";
import { captureTask } from "./Capture.ts";
import { Chat } from "./Chat.ts";
import { Store } from "./Store.ts";
import { openStore, runOn, type StoreApp } from "./tear-store.ts";

type Act =
  | { op: "capture"; tag: string; repo?: string }
  | { op: "toggleChat" }
  | { op: "complete"; index: number };

type Reply =
  | { op: "capture"; ok: true; taskId: string; sessionId: string }
  | { op: "capture"; ok: false }
  | { op: "toggleChat"; online: boolean }
  | { op: "complete"; ok: boolean };

interface TaskView {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly sessionLinks: ReadonlyArray<string>;
}

interface Snap {
  readonly online: boolean;
  readonly tasks: ReadonlyArray<TaskView>;
  readonly prompts: ReadonlyArray<string>;
}

interface State {
  seq: number;
  succeeded: number;
  deliveredTags: Array<string>;
}

interface CaptureApp extends StoreApp<Chat> {
  readonly online: { value: boolean };
  readonly prompts: Array<string>;
  readonly sessionSeq: { value: number };
}

const makeChatLayer = (state: {
  online: () => boolean;
  prompts: Array<string>;
  nextSession: () => string;
}) =>
  Layer.succeed(
    Chat,
    Chat.of({
      get: () => Effect.die("unused"),
      listSessions: () => Effect.succeed({ sessions: [], capped: false }),
      createSession: () => Effect.die("unused"),
      renameSession: () => Effect.die("unused"),
      archiveSession: () => Effect.void,
      models: Effect.succeed([]),
      send: (input) => {
        if (!state.online()) {
          return Effect.fail(
            new Api.ChatUnavailable({ message: "OpenCode offline" }),
          );
        }

        state.prompts.push(input.text);

        return Effect.succeed(state.nextSession());
      },
      setModel: () => Effect.void,
      compact: () => Effect.void,
      stop: () => Effect.void,
      resolveSessions: () => Effect.succeed([]),
      events: () => {
        throw new Error("unused");
      },
    }),
  );

const decodeCaptureOk = Schema.decodeUnknownOption(
  Schema.Struct({
    op: Schema.Literal("capture"),
    ok: Schema.Literal(true),
    taskId: Schema.String,
    sessionId: Schema.String,
  }),
);

const captureHost = host<CaptureApp, Act, Reply, Snap>({
  open: async () => {
    const online = { value: true };
    const prompts: Array<string> = [];
    const sessionSeq = { value: 0 };

    const base = await openStore(
      makeChatLayer({
        online: () => online.value,
        prompts,
        nextSession: () => `ses_${++sessionSeq.value}`,
      }),
    );

    return { ...base, online, prompts, sessionSeq };
  },
  act: async (app, a) => {
    switch (a.op) {
      case "capture": {
        const exit = await runOn(
          app,
          captureTask({
            text: `Capture ${a.tag}\nDetails for ${a.tag}`,
            ...(a.repo !== undefined && { repo: a.repo }),
          }),
        );

        if (Exit.isSuccess(exit)) {
          return {
            op: "capture",
            ok: true,
            taskId: exit.value.task.id,
            sessionId: exit.value.sessionId ?? "",
          };
        }

        return { op: "capture", ok: false };
      }

      case "toggleChat": {
        app.online.value = !app.online.value;

        return { op: "toggleChat", online: app.online.value };
      }

      case "complete": {
        const tasksExit = await runOn(
          app,
          Effect.flatMap(Store, (store) => store.tasks(false)),
        );

        if (!Exit.isSuccess(tasksExit)) return { op: "complete", ok: false };

        const target = tasksExit.value[a.index];

        if (target === undefined) return { op: "complete", ok: false };

        const editExit = await runOn(
          app,
          Effect.flatMap(Store, (store) =>
            store.editTask(target.id, { state: "done" }),
          ),
        );

        return { op: "complete", ok: Exit.isSuccess(editExit) };
      }
    }
  },
  observe: async (app) => {
    const exit = await runOn(
      app,
      Effect.flatMap(Store, (store) => store.tasks(true)),
    );

    const list = Exit.isSuccess(exit) ? exit.value : [];

    return {
      online: app.online.value,
      tasks: list.map((task) => ({
        id: task.id,
        title: task.title,
        state: task.state,
        sessionLinks: task.links
          .filter((link) => link.kind === "session")
          .map((link) => link.ref),
      })),
      prompts: [...app.prompts],
    };
  },
  close: (app) => app.runtime.dispose(),
});

export default test<Act, State, { capture: typeof captureHost }>({
  id: "capture-lifecycle",
  maxSteps: 14,
  concurrency: 2,
  hosts: { capture: captureHost },
  state: () => ({ seq: 0, succeeded: 0, deliveredTags: [] }),
  choices(w): Choice<Act>[] {
    const n = w.state.seq;

    const items: Array<Choice<Act>> = [
      choice<Act>({ op: "capture", tag: `n${n}` }, 3),
      choice<Act>({ op: "capture", tag: `r${n}`, repo: "timmo001/upkeep" }, 2),
      choice<Act>({ op: "toggleChat" }, 1),
    ];

    const openCount = w.snapshots.capture.tasks.filter(
      (task) => task.state === "working",
    ).length;

    if (openCount > 0) {
      items.push(choice<Act>({ op: "complete", index: 0 }, 1));
    }

    return items;
  },
  act(w, a) {
    if (a.op === "capture") w.state.seq += 1;
    w.hosts.capture.send(a);
  },
  reply(w, sent, reply) {
    if (sent.action.op !== "capture") return;

    const decoded = decodeCaptureOk(reply);

    if (Option.isSome(decoded)) {
      w.state.succeeded += 1;
      w.state.deliveredTags.push(sent.action.tag);
      assert(
        decoded.value.sessionId !== "",
        "capture-links-session",
        "succeeded capture must return a sessionId",
      );
    }
  },
  check(w) {
    const snap = w.snapshots.capture;

    expect(snap.tasks.length, "no-orphaned-tasks").toEqual(w.state.succeeded);
    expect(snap.prompts.length, "prompt-count-matches-tasks").toEqual(
      w.state.succeeded,
    );

    for (const task of snap.tasks) {
      assert(
        task.title.length > 0 && task.title.length <= 72,
        "title-bounded",
        `task title out of bounds: ${task.title.length}`,
      );
      assert(
        task.sessionLinks.length === 1,
        "exactly-one-session-link",
        `task ${task.id} had ${task.sessionLinks.length} session links`,
      );
    }

    for (const tag of w.state.deliveredTags) {
      assert(
        snap.prompts.some((prompt) => prompt.includes(`Capture ${tag}`)),
        "prompt-preserves-capture-text",
        `missing delivered capture text for ${tag}`,
      );
    }
  },
});
