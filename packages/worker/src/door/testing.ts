/**
 * An Inbox door's stand-ins, for the door's Tear model: this machine's
 * Plannotator Inbox as an in-memory fake answered through a stand-in
 * `ChildProcessSpawner` (what the door runs is `plannotator inbox call
 * <action> <json>`; stdout is one JSON result, a refusal is exit 1 with
 * `<code>: <message>` on stderr), and a small stand-in for the server's Inbox
 * service (S11, which merges after this part) that de-duplicates `ingest` by
 * message id and records what it was given. Times come from the model's own
 * clock, never the machine's.
 */
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { IncomingReply } from "@upkeep/api/inbox/Schema";
import { Routed } from "@upkeep/api/inbox/Schema";
import type { Interface } from "@upkeep/api/inbox/Service";
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import { CoordinatorId, InboxThreadId, MachineId } from "@upkeep/api/ids";
import {
  Effect,
  Layer,
  Predicate,
  Redacted,
  Schema,
  Sink,
  Stream,
} from "effect";

export const machine = Schema.decodeUnknownSync(MachineId)("door-machine");

const decodeThread = Schema.decodeUnknownSync(InboxThreadId);
const general = Schema.decodeUnknownSync(CoordinatorId)("general");

/** What the door passes `plannotator inbox call`, as far as the fake reads it. */
const CallInput = Schema.Struct({
  idempotency_key: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  reply_to: Schema.optionalKey(Schema.String),
  supersedes: Schema.optionalKey(Schema.String),
  subject: Schema.optionalKey(Schema.String),
  thread_id: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
});

type CallInput = typeof CallInput.Type;

const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(CallInput));

export interface FakeMessage {
  readonly id: string;
  readonly author: "agent" | "person";
  readonly body: string;
  readonly replyTo: string | undefined;
  readonly at: number;
  readonly answers: Readonly<Record<string, string>>;
  readonly key: string | undefined;
}

export class FakeInbox {
  up = true;
  now = 0;
  readonly threads = new Map<string, Array<FakeMessage>>();
  /** Posted messages by idempotency key. */
  readonly keyed = new Map<string, { thread: string; message: string }>();
  /** Every post that reached the Inbox with a key, counting repeats that were refused. */
  readonly posts: Array<{ key: string | undefined; fresh: boolean }> = [];
  private counter = 0;

  private id(prefix: string) {
    this.counter += 1;

    return `${prefix}_${String(this.counter).padStart(6, "0")}`;
  }

  private find(message: string) {
    for (const [thread, list] of this.threads)
      if (list.some((each) => each.id === message)) return thread;

    return undefined;
  }

  /** He writes in a thread. */
  person(thread: string, body: string, answers: Record<string, string> = {}) {
    const list = this.threads.get(thread);

    if (list === undefined) return undefined;

    const newest = list.at(-1);

    const message: FakeMessage = {
      id: this.id("msg"),
      author: "person",
      body,
      replyTo: newest?.id,
      at: this.now,
      answers,
      key: undefined,
    };

    list.push(message);

    return message;
  }

  /** What the Inbox does with one `inbox call`: stdout, or a refusal. */
  call(action: string, input: CallInput) {
    const refuse = (text: string) => ({ exit: 1, out: "", err: text });

    const ok = (value: Schema.Json) => ({
      exit: 0,
      out: JSON.stringify(value),
      err: "",
    });

    if (!this.up) return refuse("inbox_off: The Inbox is off");

    if (action === "send_message") {
      const key = input.idempotency_key;
      const body = input.body ?? "";
      const replyTo = input.reply_to;
      const known = key === undefined ? undefined : this.keyed.get(key);

      this.posts.push({ key, fresh: known === undefined });

      if (known !== undefined)
        return ok({ message_id: known.message, thread_id: known.thread });

      if (input.supersedes !== undefined) {
        const thread = this.find(input.supersedes);

        if (thread === undefined)
          return refuse("invalid_supersedes: no such message");

        return refuse("invalid_supersedes: that message has no open questions");
      }

      let thread: string | undefined;

      if (replyTo !== undefined) {
        thread = this.find(replyTo);

        if (thread === undefined)
          return refuse("not_found: no message " + replyTo);
      } else if (input.subject !== undefined) {
        thread = this.id("thr");
        this.threads.set(thread, []);
      } else return refuse("validation_error: needs a subject or reply_to");

      const message: FakeMessage = {
        id: this.id("msg"),
        author: "agent",
        body,
        replyTo,
        at: this.now,
        answers: {},
        key,
      };

      this.threads.get(thread)?.push(message);

      if (key !== undefined)
        this.keyed.set(key, { thread, message: message.id });

      return ok({ message_id: message.id, thread_id: thread });
    }

    if (action === "read_thread") {
      const thread = this.threads.get(input.thread_id ?? "");

      if (thread === undefined) return refuse("not_found: no such thread");

      const after = input.after;

      const from =
        after === undefined
          ? 0
          : thread.findIndex((each) => each.id === after) + 1;

      const limit = input.limit ?? thread.length;

      const shown = thread.slice(from).slice(-limit);

      return ok({
        thread: {
          messages: shown.map((message) => ({
            id: message.id,
            author: { kind: message.author },
            created_at: new Date(message.at).toISOString(),
            reply_to: message.replyTo ?? null,
            body: message.body,
          })),
          // As the live Inbox does: every question of the thread, whatever
          // `after` says, its answer on the message that asked it.
          questions: thread.flatMap(({ replyTo, answers }) =>
            replyTo === undefined
              ? []
              : Object.entries(answers).map(([key, text]) => ({
                  message_id: replyTo,
                  key,
                  answer: { selected: [text], note: null },
                })),
          ),
        },
      });
    }

    return refuse(`unknown_action: ${action}`);
  }

  /** The `ChildProcessSpawner` the door runs `plannotator` through. */
  readonly spawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const [, , action = "", json = "{}"] = ChildProcess.isStandardCommand(
          command,
        )
          ? command.args.map((word) =>
              Predicate.isString(word) ? word : Redacted.value(word),
            )
          : [];

        const answer = this.call(action, decodeInput(json));

        const stdout = new TextEncoder().encode(answer.out);
        const stderr = new TextEncoder().encode(answer.err);

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(answer.exit)),
          exitStatus: Effect.die("not used"),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(stdout),
          stderr: Stream.make(stderr),
          all: Stream.make(stdout, stderr),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );
}

/** What the server's Inbox was given, and how it routed it. */
export interface Ingested {
  readonly reply: IncomingReply;
  readonly routed: Routed;
}

export class Server {
  /** The threads Upkeep sent into through this door. */
  readonly threads = new Set<string>();
  readonly ingested: Array<Ingested> = [];
  private readonly seen = new Set<string>();

  readonly layer = Layer.succeed(
    InboxService,
    InboxService.of({
      doors: () => Effect.succeed([]),
      setPrimary: () => Effect.die("not used"),
      send: () => Effect.die("not used"),
      sendHeld: () => Effect.die("not used"),
      withdraw: () => Effect.die("not used"),
      ingest: (reply) =>
        Effect.sync((): Routed => {
          const duplicate = this.seen.has(reply.message);

          this.seen.add(reply.message);

          const routed: Routed = duplicate
            ? Routed.cases.Duplicate.make({ message: reply.message })
            : Routed.cases.Coordinator.make({ coordinator: general });

          this.ingested.push({ reply, routed });

          return routed;
        }),
      threads: () =>
        Effect.succeed(
          [...this.threads].map((id) => ({
            id: decodeThread(id),
            subject: "s",
            door: machine,
          })),
        ),
    } satisfies Interface),
  );
}
