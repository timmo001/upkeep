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

const Project = Schema.fromJsonString(
  Schema.Struct({ project: Schema.Struct({ id: Schema.String }) }),
);

const Threads = Schema.fromJsonString(
  Schema.Struct({
    threads: Schema.Array(
      Schema.Struct({ name: Schema.NullOr(Schema.String) }),
    ),
  }),
);

/** The id of the Inbox project that `folder` is filed under, from what `read_thread` prints for it. */
export const projectId = (listing: string) =>
  Option.map(
    Schema.decodeUnknownOption(Project)(listing),
    ({ project }) => project.id,
  );

/** Whether a listing of a project's open threads has one called `name`. */
export const hasThreadNamed = (listing: string, name: string) =>
  Option.exists(Schema.decodeUnknownOption(Threads)(listing), ({ threads }) =>
    threads.some((thread) => thread.name?.trim() === name.trim()),
  );

/** Runs `plannotator inbox` with these arguments and gives what it printed. */
export type Run = (args: ReadonlyArray<string>) => Promise<string>;

/**
 * Whether an open thread called `name` is already in the project of `folder`,
 * as the Inbox's own `read_thread` (which names the project of a folder) and
 * `threads list` say. A lookup that fails says no, so the thread gets its
 * footer.
 */
export const namedThreadExists = (run: Run, folder: string, name: string) =>
  (async () => {
    const id = projectId(
      await run([
        "call",
        "read_thread",
        JSON.stringify({ project_path: folder }),
      ]),
    );

    return (
      Option.isSome(id) &&
      hasThreadNamed(
        await run([
          "threads",
          "list",
          "--project",
          id.value,
          "--all",
          "--json",
        ]),
        name,
      )
    );
  })().catch(() => false);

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
