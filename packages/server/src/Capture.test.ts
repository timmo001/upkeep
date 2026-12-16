/**
 * Unit tests for server-side capture: title/summary derivation, coordinator
 * prompt formatting, task creation + session linking, and rollback on chat
 * unavailability.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Api } from "@upkeep/api";
import { Effect, Exit, Layer } from "effect";
import {
  captureTask,
  formatCapturePrompt,
  taskSummaryForCapture,
  taskTitleForCapture,
} from "./Capture.ts";
import { Chat } from "./Chat.ts";
import { Store } from "./Store.ts";

const makeFakeChat = (options: {
  readonly fail?: boolean;
  readonly sent: Array<Api.ChatSendInput>;
  readonly sessionId?: string;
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
        options.sent.push(input);

        return options.fail === true
          ? Effect.fail(
              new Api.ChatUnavailable({ message: "OpenCode is offline" }),
            )
          : Effect.succeed(options.sessionId ?? "ses_coord_1");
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

describe("Capture helpers", () => {
  test("taskTitleForCapture prefers explicit title hint and truncates to 72 chars", () => {
    expect(
      taskTitleForCapture({
        text: "Body line",
        title: "  Explicit   title  ",
      }),
    ).toBe("Explicit title");

    const long = "a".repeat(90);
    const derived = taskTitleForCapture({ text: long });

    expect(derived.length).toBeLessThanOrEqual(72);
    expect(derived.endsWith("…")).toBe(true);
  });

  test("taskTitleForCapture falls back to first non-empty line, then attachment name", () => {
    expect(taskTitleForCapture({ text: "\n\n  Check  CI logs \nmore" })).toBe(
      "Check CI logs",
    );
    expect(
      taskTitleForCapture({
        text: "   ",
        files: [{ uri: "data:text/plain;base64,QQ==", name: "trace.log" }],
      }),
    ).toBe("Captured: trace.log");
    expect(
      taskTitleForCapture({
        text: "",
        files: [{ uri: "data:text/plain;base64,QQ==" }],
      }),
    ).toBe("Captured note");
  });

  test("taskSummaryForCapture names explicit repo when provided", () => {
    expect(
      taskSummaryForCapture({ text: "hello", repo: "timmo001/upkeep" }),
    ).toContain("timmo001/upkeep");
    expect(taskSummaryForCapture({ text: "hello" })).toContain("Captured note");
  });

  test("formatCapturePrompt preserves wording verbatim and reflects repo choice", () => {
    const task = {
      id: "tsk_123",
      title: "Investigate flaky build",
      state: "working" as const,
      summary: "Captured note",
      links: [],
      createdAt: 1,
      updatedAt: 1,
      endedAt: null,
    };

    const withRepo = formatCapturePrompt(
      {
        text: "Look at https://example.com\nLine two",
        repo: "timmo001/upkeep",
      },
      task,
    );

    expect(withRepo).toContain("Task: tsk_123");
    expect(withRepo).toContain("Target repository: timmo001/upkeep");
    expect(withRepo).toContain("Look at https://example.com\nLine two");

    const autoRepo = formatCapturePrompt({ text: "General thought" }, task);

    expect(autoRepo).toContain("Target repository: automatic");
  });
});

describe("captureTask", () => {
  test("creates a task, prompts the coordinator with attachments, and links the session", async () => {
    const sent: Array<Api.ChatSendInput> = [];

    const layer = Layer.mergeAll(
      Store.layerFile(":memory:"),
      makeFakeChat({ sent, sessionId: "ses_capture_42" }),
    ).pipe(Layer.provide(BunServices.layer));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* captureTask({
          text: "Investigate Web Share Target on Android",
          repo: "timmo001/upkeep",
          files: [
            {
              uri: "data:image/png;base64,iVBORw0KGgo=",
              name: "screen.png",
            },
          ],
        });

        const store = yield* Store;
        const stored = yield* store.task(captured.task.id);

        return { captured, stored };
      }).pipe(Effect.provide(layer)),
    );

    expect(result.captured.sessionId).toBe("ses_capture_42");
    expect(result.stored.state).toBe("working");
    expect(result.stored.title).toBe("Investigate Web Share Target on Android");
    expect(result.stored.links).toEqual([
      expect.objectContaining({ kind: "session", ref: "ses_capture_42" }),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(result.stored.id);
    expect(sent[0]?.text).toContain("timmo001/upkeep");
    expect(sent[0]?.files).toHaveLength(1);
  });

  test("removes the task when Chat is unavailable so no orphaned task remains", async () => {
    const sent: Array<Api.ChatSendInput> = [];

    const layer = Layer.mergeAll(
      Store.layerFile(":memory:"),
      makeFakeChat({ fail: true, sent }),
    ).pipe(Layer.provide(BunServices.layer));

    const { exit, remaining } = await Effect.runPromise(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          captureTask({ text: "Will fail to deliver" }),
        );

        const store = yield* Store;
        const remaining = yield* store.tasks(true);

        return { exit, remaining };
      }).pipe(Effect.provide(layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(remaining).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });
});
