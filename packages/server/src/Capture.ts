/**
 * Turning a quick capture (a note, idea, URL or attachment from the dashboard
 * or phone share sheet) into a coordinator task handed straight to the general
 * agent to triage and research. Reuses `Store`'s task table and `Chat.send`
 * rather than keeping a separate capture queue or daemon.
 */
import type { Api, Domain } from "@upkeep/api";
import { Effect } from "effect";
import { Chat } from "./Chat.ts";
import { Store } from "./Store.ts";

const maxTitleLength = 72;

const truncateTitle = (value: string): string =>
  value.length <= maxTitleLength
    ? value
    : `${value.slice(0, maxTitleLength - 1).trimEnd()}…`;

/** Derive a concise task title from an explicit title hint or the capture's first non-empty line. */
export const taskTitleForCapture = (input: Api.TaskCaptureInput): string => {
  const hint = input.title?.trim().replaceAll(/\s+/g, " ") ?? "";

  if (hint !== "") return truncateTitle(hint);

  const firstLine = input.text
    .split(/\r?\n/)
    .map((line) => line.trim().replaceAll(/\s+/g, " "))
    .find((line) => line !== "");

  if (firstLine !== undefined) return truncateTitle(firstLine);

  const firstFile = input.files?.[0]?.name?.trim();

  return firstFile !== undefined && firstFile !== ""
    ? truncateTitle(`Captured: ${firstFile}`)
    : "Captured note";
};

/** Build the initial one-line summary stored on the new task. */
export const taskSummaryForCapture = (input: Api.TaskCaptureInput): string => {
  const repo = input.repo?.trim() ?? "";

  return repo !== ""
    ? `Captured for ${repo}; handed to the general agent`
    : "Captured note; handed to the general agent";
};

/**
 * Build the coordinator prompt for a captured note. Preserves the human's
 * wording verbatim and carries over Notes' capture research expectations so the
 * general agent triages, investigates and records findings on the task.
 */
export const formatCapturePrompt = (
  input: Api.TaskCaptureInput,
  task: Domain.Task,
): string => {
  const repo = input.repo?.trim() ?? "";
  const text = input.text.trim();
  const titleHint = input.title?.trim() ?? "";

  return [
    "Captured note to triage and research:",
    `Task: ${task.id}`,
    ...(titleHint === "" ? [] : [`Title: ${titleHint}`]),
    repo !== ""
      ? `Target repository: ${repo} (explicitly chosen; do not override it from the note text)`
      : "Target repository: automatic (infer from the note, or keep it repo-agnostic if none fits)",
    "",
    "<capture>",
    text !== "" ? text : "(No text; see the attached files.)",
    "</capture>",
    "",
    `Triage and research this capture: inspect relevant repository code, wiki pages, git history or primary external sources as needed, spawning a worker session with \`worker_start\`, passing \`task: ${task.id}\` so it's linked to this task under your session, when deeper investigation or follow-up work is warranted. Preserve the original wording and intent; if evidence or existing decisions conflict with it, surface the conflict and ask rather than silently overriding it. Keep the task record updated with its state, summary and any linked notes, issues or pull requests.`,
  ].join("\n");
};

/**
 * Create a working coordinator task for a capture, send it to the general
 * agent, and link the coordinator session to the task. Removes the task if the
 * agent prompt cannot be delivered so no orphaned task is left behind.
 */
export const captureTask = Effect.fn("Capture.captureTask")(function* (
  input: Api.TaskCaptureInput,
) {
  const store = yield* Store;
  const chat = yield* Chat;

  const created = yield* store
    .addTask({
      title: taskTitleForCapture(input),
      state: "working",
      summary: taskSummaryForCapture(input),
      links: [],
    })
    .pipe(Effect.orDie);

  const sessionId = yield* chat
    .send({
      text: formatCapturePrompt(input, created),
      ...(input.files !== undefined &&
        input.files.length > 0 && { files: input.files }),
    })
    .pipe(
      Effect.onError(() => store.removeTask(created.id).pipe(Effect.ignore)),
    );

  const linked = yield* store
    .linkTask(created.id, { kind: "session", ref: sessionId })
    .pipe(Effect.orElseSucceed(() => created));

  return { task: linked, sessionId };
});
