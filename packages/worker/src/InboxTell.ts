/**
 * Telling you something in the Plannotator Inbox that needs nothing of you,
 * such as a pull request merging, then archiving the thread it went to, so
 * it reads as news rather than waiting on you.
 */
import { Effect, Schema } from "effect";
import { run } from "./Command";
import type * as Settings from "./settings";

/** The thread merges are told in when there's none of their own. */
export const mergedThread = "Upkeep: merged pull requests";

/** A message to post with the Inbox's `send_message`. */
export interface Message {
  readonly project_path: string;
  readonly body: string;
  readonly idempotency_key: string;
  /** A new thread's name and subject, when it isn't a reply. */
  readonly thread?: string;
  readonly subject?: string;
  readonly reply_to?: string;
  /** Your open questions in the thread that no longer apply, `<message>/<question>`. */
  readonly supersedes?: ReadonlyArray<string>;
  /** Files to show beside the message, absolute or relative to `project_path`. */
  readonly attachments?: ReadonlyArray<string>;
}

const Sent = Schema.fromJsonString(
  Schema.Struct({
    message_id: Schema.String,
    thread_id: Schema.String,
    questions: Schema.optionalKey(
      Schema.Array(Schema.Struct({ key: Schema.String })),
    ),
  }),
);

/** The folder the Inbox files Upkeep's own threads under. */
export const projectOf = (settings: Settings.Settings) =>
  settings.assist?.project ?? process.cwd();

/**
 * Post the message, leaving its thread open. Fails when it can't be sent,
 * such as to a thread on another machine, which can't be written to from
 * here.
 */
export const send = (message: Message) =>
  run(
    "plannotator",
    ["inbox", "call", "send_message", JSON.stringify(message)],
    { cwd: message.project_path, trusted: "" },
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Sent)));

/**
 * Archive the thread a message is in, pointing to `movedTo` when its
 * follow-up lives in another thread. The Inbox only takes a thread it can
 * point to, so one it refuses archives without the pointer.
 */
export const archive = (
  message: string,
  project: string,
  movedTo: string | null = null,
) => {
  const resolve = (input: Record<string, string>) =>
    run(
      "plannotator",
      ["inbox", "call", "resolve_message", JSON.stringify(input)],
      { cwd: project, trusted: "" },
    ).pipe(Effect.asVoid);

  return movedTo === null
    ? resolve({ message_id: message })
    : resolve({ message_id: message, moved_to: movedTo }).pipe(
        Effect.catch(() => resolve({ message_id: message })),
      );
};

/** Post the message, then archive its thread. Fails as `send` does. */
export const sendAndArchive = (message: Message) =>
  send(message).pipe(
    Effect.tap(({ thread_id }) => archive(thread_id, message.project_path)),
  );
