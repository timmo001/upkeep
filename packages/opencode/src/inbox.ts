/**
 * Every Plannotator Inbox thread an OpenCode session starts says where the
 * session is: its ID, the machine and the folder. Brought back from the
 * replaced plugin, which did the same.
 */
import { Schema } from "effect";

const SendInput = Schema.Struct({
  action: Schema.String,
  body: Schema.optional(Schema.String),
  reply_to: Schema.optional(Schema.String),
  /** A thread name: the same name is the same open thread, so a message with one may join a thread rather than start it. */
  thread: Schema.optional(Schema.String),
  thread_id: Schema.optional(Schema.String),
});

/** The fields of a `plannotator_inbox` call that say whether it starts a thread. */
export const decodeSendInput = Schema.decodeUnknownOption(SendInput);

/** Whether a `plannotator_inbox` call sends a message with a body. */
export const carriesBody = (input: typeof SendInput.Type) =>
  (input.action === "send_message" || input.action === "submit_guide") &&
  input.body !== undefined &&
  input.body.trim() !== "";

/** Whether a `plannotator_inbox` call starts a thread with a body to sign: not a reply, and not a message into a thread by its name or id, which already has its first message. */
export const startsThread = (input: typeof SendInput.Type) =>
  carriesBody(input) &&
  input.reply_to === undefined &&
  input.thread === undefined &&
  input.thread_id === undefined;

/** The line that ends a thread's first message, saying where its session is. */
export const footer = (session: {
  readonly session: string;
  readonly directory: string;
  readonly machine: string;
}) =>
  `Session \`${session.session}\` on ${session.machine} · \`${session.directory}\``;
