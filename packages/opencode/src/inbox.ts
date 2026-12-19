/**
 * Every Plannotator Inbox thread an OpenCode session starts says where the
 * session is: its ID, the machine and the folder. Brought back from the
 * replaced plugin, which did the same. A send that names a thread starts it
 * only when no open thread of that name is in the project yet, which is
 * looked up first.
 */
import { Option, Schema } from "effect";
import { resolve } from "node:path";

const SendInput = Schema.Struct({
  action: Schema.String,
  body: Schema.optional(Schema.String),
  reply_to: Schema.optional(Schema.String),
  /** A thread name: the same name is the same open thread, so a message with one may join a thread rather than start it. */
  thread: Schema.optional(Schema.String),
  thread_id: Schema.optional(Schema.String),
  /** The project the message is filed under when it isn't the session's folder. */
  project_path: Schema.optional(Schema.String),
});

/** The fields of a `plannotator_inbox` call that say whether it starts a thread. */
export const decodeSendInput = Schema.decodeUnknownOption(SendInput);

/** Whether a `plannotator_inbox` call sends a message with a body. */
export const carriesBody = (input: typeof SendInput.Type) =>
  (input.action === "send_message" || input.action === "submit_guide") &&
  input.body !== undefined &&
  input.body.trim() !== "";

/** Whether a `plannotator_inbox` call may start a thread with a body to sign: not a reply, and not a message into a thread by its id. One that names a thread starts it only if that name is new, which `namedThreadExists` says. */
export const startsThread = (input: typeof SendInput.Type) =>
  carriesBody(input) &&
  input.reply_to === undefined &&
  input.thread_id === undefined;

/** The folder a call files its message under: its `project_path`, else the session's own folder. */
export const projectFolder = (
  input: typeof SendInput.Type,
  sessionFolder: string,
) =>
  input.project_path === undefined
    ? sessionFolder
    : resolve(sessionFolder, input.project_path);

const Threads = Schema.fromJsonString(
  Schema.Struct({
    threads: Schema.Array(
      Schema.Struct({
        /** Only the name the thread was given, never its subject. */
        thread_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
        /** Set on a thread that was archived. */
        resolved_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);

/** How many of a project's threads, newest activity first, the lookup reads. */
const listed = 100;

/** Whether `read_thread`'s listing of a project's threads has an open one whose `thread_name` is `name`. A thread with only a subject has no name. */
export const hasThreadNamed = (listing: string, name: string) =>
  Option.exists(Schema.decodeUnknownOption(Threads)(listing), ({ threads }) =>
    threads.some(
      (thread) =>
        thread.resolved_at == null &&
        thread.thread_name?.trim() === name.trim(),
    ),
  );

/** Runs `plannotator inbox` with these arguments and gives what it printed. */
export type Run = (args: ReadonlyArray<string>) => Promise<string>;

/**
 * Whether an open thread called `name` is already in the project of `folder`,
 * as the Inbox's own `read_thread` listing of that project (the threads of
 * anyone, with their `thread_name`) says. A lookup that fails says no, so the
 * thread gets its footer.
 */
export const namedThreadExists = (run: Run, folder: string, name: string) =>
  run([
    "call",
    "read_thread",
    JSON.stringify({
      project_path: folder,
      asked_by: "anyone",
      limit: listed,
    }),
  ])
    .then((listing) => hasThreadNamed(listing, name))
    .catch(() => false);

/* oxlint-disable timmo-effect/prefer-platform-services -- the plugin imports nothing from Upkeep, so it asks `plannotator` with plain Bun */
/** `plannotator inbox <args>` on this machine, giving up after a few seconds. */
export const runInbox: Run = async (args) => {
  const child = Bun.spawn(["plannotator", "inbox", ...args], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    timeout: 5000,
  });

  return new Response(child.stdout).text();
};
/* oxlint-enable timmo-effect/prefer-platform-services */

/** The line that ends a thread's first message, saying where its session is. */
export const footer = (session: {
  readonly session: string;
  readonly directory: string;
  readonly machine: string;
}) =>
  `Session \`${session.session}\` on ${session.machine} · \`${session.directory}\``;
