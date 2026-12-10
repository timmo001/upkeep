/**
 * Every Plannotator Inbox thread an OpenCode session starts says where the
 * session is: a link that opens it, the machine and the folder. The link is
 * Upkeep's `upkeep://open/…`, which `upkeep open` handles on any machine,
 * finding the session on the one that has it.
 */
import { Schema } from "effect";

const SendInput = Schema.Struct({
  action: Schema.String,
  body: Schema.optional(Schema.String),
  reply_to: Schema.optional(Schema.String),
});

/** The fields of a `plannotator_inbox` call that say whether it starts a thread. */
export const decodeSendInput = Schema.decodeUnknownOption(SendInput);

/** Whether a `plannotator_inbox` call sends a message with a body. */
export const carriesBody = (input: typeof SendInput.Type) =>
  (input.action === "send_message" || input.action === "submit_guide") &&
  input.body !== undefined &&
  input.body.trim() !== "";

/** Whether a `plannotator_inbox` call starts a thread with a body to sign. */
export const startsThread = (input: typeof SendInput.Type) =>
  carriesBody(input) && input.reply_to === undefined;

/** A session's `upkeep://open/<session>?directory=…&title=…` link. */
export const sessionLink = (session: {
  readonly session: string;
  readonly directory: string;
  readonly title: string;
}) =>
  `upkeep://open/${encodeURIComponent(session.session)}?${new URLSearchParams({
    directory: session.directory,
    title: session.title,
  }).toString()}`;

/** The line that ends a thread's first message, saying where its session is. */
export const footer = (session: {
  readonly session: string;
  readonly directory: string;
  readonly title: string;
  readonly machine: string;
}) =>
  `[Open the session](${sessionLink(session)}) on ${session.machine} · \`${session.directory}\``;
