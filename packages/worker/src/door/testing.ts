/**
 * An Inbox door's stand-ins, for the door's Tear model: this machine's
 * Plannotator Inbox as an in-memory fake, answered the two ways the door
 * reaches it (`layer`): over loopback HTTP through a stand-in `HttpClient`,
 * with a registry in a folder of its own (`POST /mcp` takes a `tools/call` and
 * answers as an event stream, a refusal as `isError` text led by its code;
 * `GET` answers the window's routes), and, for what the HTTP side doesn't
 * answer, through a stand-in `ChildProcessSpawner` (`plannotator inbox call
 * <action> <json>`: stdout is one JSON result, a refusal is exit 1 with
 * `<code>: <message>` on stderr). `system` tests serve the same answers over a
 * real socket, from `http`. Also a small stand-in for the server's Inbox
 * service (S11, which merges after this part) that de-duplicates `ingest` by
 * message id and records what it was given. Times come from the model's own
 * clock, never the machine's.
 *
 * The fake refuses what the live Inbox does: a thread's id is its first
 * message's; `supersedes` must be a list of message ids; a key reused with
 * other parameters; a question in a window of a read sits inline on its
 * message and, for a message outside the window, in the thread's list with
 * the id of the message that asked; a question counts as an answer only once
 * it's sent (`sent` or `closed`), never while it's a draft (`open`, `picked`);
 * a read of a thread with no session settles his replies unless it's marked
 * as a peek. It archives as Plannotator 0.29.62 does: `inbox threads archive`
 * sets the time once, closing the open cards, and a thread archived once is
 * listed again only while an agent's message since is unread or a card asked
 * since is open; `inbox threads read` refuses one that is listed as archived;
 * `resolve_message` only puts a thread in Done; `GET /api/inbox/threads/<id>`
 * shows a thread with how many of the agents' newest messages he hasn't seen,
 * those since he last read it, looked at it or wrote in it. With `threadCommands` off it
 * is an older Inbox, with no `inbox threads`, where `resolve_message`
 * archives: the thread is open again once a message is written after it, and
 * archiving it again changes nothing until it is reopened first. A message
 * that is only a question
 * already asked in its thread isn't posted, and its answer says so
 * (`posted: false`), as the live one's does. Its refusals are long, as the live ones are.
 */
import { ChildProcess, ChildProcessSpawner } from "effect/process";
/* oxlint-disable timmo-effect/prefer-platform-services -- the registry changes from synchronous fake-Inbox methods, outside the code under test */
import { rmSync, writeFileSync } from "node:fs";
import { CoordinatorNotFound } from "@upkeep/api/coordinators/Schema";
import type { Interface as CoordinatorsInterface } from "@upkeep/api/coordinators/Service";
import { Service as CoordinatorsService } from "@upkeep/api/coordinators/Service";
import {
  HeldNotFound,
  Held as HeldItemSchema,
  ReviewDetail as ReviewDetailSchema,
  type Held as HeldItem,
  type ReviewDetail,
} from "@upkeep/api/held/Schema";
import type { Interface as HeldInterface } from "@upkeep/api/held/Service";
import { Service as HeldService } from "@upkeep/api/held/Service";
import type { IncomingReply, ReportWaiting } from "@upkeep/api/inbox/Schema";
import { Routed } from "@upkeep/api/inbox/Schema";
import type { Interface as InboxInterface } from "@upkeep/api/inbox/Service";
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import {
  CoordinatorId,
  InboxThreadId,
  MachineId,
  SessionId,
} from "@upkeep/api/ids";
import {
  Profile,
  SessionNotFound,
  type Session,
} from "@upkeep/api/sessions/Schema";
import type { Interface as SessionsInterface } from "@upkeep/api/sessions/Service";
import { Service as SessionsService } from "@upkeep/api/sessions/Service";
import {
  ConfigProvider,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Sink,
  Stream,
} from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

export const machine = Schema.decodeUnknownSync(MachineId)("door-machine");

const decodeThread = Schema.decodeUnknownSync(InboxThreadId);
const general = Schema.decodeUnknownSync(CoordinatorId)("general");

/** What the door passes `plannotator inbox call`, as far as the fake reads it. */
const CallInput = Schema.Struct({
  idempotency_key: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  reply_to: Schema.optionalKey(Schema.String),
  supersedes: Schema.optionalKey(Schema.Json),
  subject: Schema.optionalKey(Schema.String),
  thread_id: Schema.optionalKey(Schema.String),
  project_path: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
  format: Schema.optionalKey(Schema.String),
  message_id: Schema.optionalKey(Schema.String),
  resolved: Schema.optionalKey(Schema.Boolean),
  guide: Schema.optionalKey(Schema.Json),
  patch: Schema.optionalKey(Schema.String),
  review: Schema.optionalKey(Schema.Boolean),
  attachments: Schema.optionalKey(Schema.Array(Schema.String)),
  approval: Schema.optionalKey(Schema.String),
  agent_name: Schema.optionalKey(Schema.String),
});

type CallInput = typeof CallInput.Type;

const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(CallInput));

/** A `tools/call` as the door posts it to `/mcp`, as far as the fake reads it. */
const decodeMcp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      params: Schema.Struct({
        name: Schema.String,
        arguments: Schema.Struct({
          ...CallInput.fields,
          agent_session: Schema.optionalKey(Schema.String),
        }),
        _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
      }),
    }),
  ),
);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export type QuestionState = "open" | "picked" | "sent" | "closed" | "replaced";

export interface FakeQuestion {
  readonly key: string;
  state: QuestionState;
  answer: string | undefined;
  /** How many times he has picked on it again: the `@<n>` of its replacing id (1 when unset). */
  revision?: number;
  /** His reply that sent the answer. */
  sentBy?: string;
}

export interface FakeMessage {
  readonly id: string;
  readonly author: "agent" | "person";
  readonly body: string;
  readonly replyTo: string | undefined;
  readonly at: number;
  /** The order it was written in, which tells two messages of one moment apart. */
  readonly stamp: number;
  /** The questions this message asks, with the state of each. */
  readonly questions: Array<FakeQuestion>;
  readonly key: string | undefined;
  /** The session an agent message was written as, with the Inbox's own tool. */
  readonly session?: string;
  /** Who the message is from, as the caller named itself. */
  readonly name?: string;
  /** For his verdict on a guided review: the review's message and the verdict, as a full read shows it. */
  verdict?: { readonly of: string; readonly verdict: string };
  /** The press of Tidy a thread's copy of it came from: the Inbox's note, listed as no reply. */
  readonly tidy?: string;
  /** The session he addressed a reply to. */
  to?: string;
  /** The question its block asks, as the Inbox compares two: its prompt and choices, case, punctuation and spacing aside. */
  readonly asks?: string;
  /** On a reply of his the Inbox's own wake put into a session. */
  delivery?: { readonly state: "delivered"; readonly session: string };
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[`*_~"'()[\]{}.,:;!?-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The question a body's block asks, compared as the live Inbox compares two, or none without one. */
const asksOf = (body: string) => {
  const block = /^:::question[^\n]*\n([\s\S]*?)^:::\s*$/m.exec(body)?.[1];

  if (block === undefined) return undefined;

  const [prompt = "", ...rest] = block.split("\n");

  const choices = rest
    .filter((line) => line.startsWith("- [ ] "))
    .map((line) => words(line.slice(6).split(" \u2014 ")[0] ?? ""))
    .toSorted();

  return JSON.stringify([words(prompt), choices]);
};

/** The files a guide names, in its sections and its unplaced ones. */
const GuideFiles = Schema.Struct({
  sections: Schema.Array(
    Schema.Struct({
      diffs: Schema.Array(Schema.Struct({ file: Schema.String })),
    }),
  ),
  unplacedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
});

const decodeGuideFiles = Schema.decodeUnknownOption(GuideFiles);

const padding =
  " It can only replace a message of yours that still has an open question, and this one has none.".repeat(
    4,
  );

export class FakeInbox {
  up = true;
  /** The address a read gives: the computer's own while the Inbox isn't published. */
  address = "http://localhost:41234/";
  now = 0;
  /** A thread by its id, which is its first message's. */
  readonly threads = new Map<string, Array<FakeMessage>>();
  /** Posted messages by idempotency key. */
  readonly keyed = new Map<
    string,
    { thread: string; message: string; signature: string }
  >();
  /** Every post that reached the Inbox with a key, counting repeats that were refused. */
  readonly posts: Array<{ key: string | undefined; fresh: boolean }> = [];
  /** How many of the next sends write their message and then fail, as a dropped link does. */
  dropReplies = 0;
  /** What happens right after each of the next refusals of a picked card, in turn. */
  readonly afterPickedRefusal: Array<() => void> = [];
  /** The folders the Inbox has projects for. */
  readonly roots: Array<string> = [];
  /** Folders that don't exist on this machine, which a listing refuses. */
  readonly absent = new Set<string>();
  /** A thread by the session that posted it with the Inbox's own tool, and the folder it filed it under. */
  /** A Tidy waiting for a session, handed out on its next listing. */
  readonly tidies = new Map<string, { id: string; text: string }>();
  readonly posters = new Map<string, { session: string; root: string }>();
  /** Sessions that later wrote in a thread another posted, from a folder of their own. */
  readonly joined = new Map<string, Array<{ session: string; root: string }>>();
  /** The folder a thread the door started was filed under, when it named one. */
  readonly filed = new Map<string, string>();
  /** The threads a session has read since he last wrote in them. */
  readonly readBySession = new Set<string>();
  /** For each message of his, the first session that read it (an empty one for a read with no session). */
  readonly readers = new Map<string, string>();
  /** The sessions the Inbox itself wakes (its live agents). */
  readonly live = new Set<string>();
  /** When each thread was archived, by the moment and order of it; it stays until the thread is brought out of the archive. */
  private readonly resolvedAt = new Map<string, number>();
  /** The newest message of each thread, by order, when `threads read` marked it read. */
  private readonly readTo = new Map<string, number>();
  /** The same for what no longer brings an archived thread back: read, or archived over. */
  private readonly putAway = new Map<string, number>();
  /** Whether this Inbox has `inbox threads`; an older one archives with `resolve_message`. */
  threadCommands = true;
  /** How the next `threads archive` calls go wrong, in turn: refused, or answered with the thread still listed. */
  readonly archiveFaults: Array<"refused" | "listed"> = [];
  /** The threads whose `threads archive` went wrong, once a time. */
  readonly faulted: Array<string> = [];
  /** Every `resolve_message` that was answered. */
  readonly resolves: Array<{ thread: string; resolved: boolean }> = [];
  /** The guided reviews that were accepted: their message, guide, patch and whether they ask for a verdict. */
  readonly guides: Array<{
    readonly message: string;
    readonly guide: Schema.Json | undefined;
    readonly patch: string;
    readonly review: boolean;
  }> = [];
  /** What happens right before each of the next closing lines of a withdrawal is written, in turn: he archives the thread by hand, say. */
  readonly beforeClosing: Array<() => void> = [];
  private counter = 0;
  private order = 0;

  private next() {
    this.order += 1;

    return this.order;
  }

  /** When a message was written, to the millisecond the Inbox shows: later ones are later, even within one moment. */
  private timeOf(message: FakeMessage) {
    return message.at + message.stamp;
  }

  /** The threads listed as archived. */
  get archived() {
    return new Set(
      [...this.resolvedAt].flatMap(([thread, resolved]) => {
        const newest = this.threads.get(thread)?.at(-1);

        const listed = this.threadCommands
          ? !this.since(thread, this.putAway) && !this.asking(thread)
          : newest === undefined || resolved >= this.timeOf(newest);

        return listed ? [thread] : [];
      }),
    );
  }

  /** The threads with an agent's message he hasn't seen. */
  get unread() {
    return new Set(
      [...this.threads.keys()].filter((thread) => this.unseen(thread).length),
    );
  }

  /** The agents' messages new to him: those since he last read, looked or wrote. */
  unseen(thread: string) {
    const messages = this.threads.get(thread) ?? [];

    const seen = Math.max(
      this.readTo.get(thread) ?? 0,
      messages.findLast((message) => message.author === "person")?.stamp ?? 0,
    );

    return messages.filter(
      (message) => message.author !== "person" && message.stamp > seen,
    );
  }

  /** He opens a thread in his window, which shows him all of it. */
  look(thread: string) {
    this.readTo.set(thread, this.threads.get(thread)?.at(-1)?.stamp ?? 0);
  }

  /** What happens right after each of the next looks at a thread's window route, in turn. */
  readonly afterShown: Array<() => void> = [];
  /** How many of the next `threads read` calls are refused. */
  readFaults = 0;

  /** `GET /api/inbox/threads/<id>`, as far as the door reads it. */
  private shown(thread: string) {
    const messages = this.threads.get(thread);

    if (messages === undefined) return undefined;

    const value = {
      row: { unseen: this.unseen(thread).length },
      thread: {
        messages: messages.map((message) => ({
          id: message.id,
          seq: message.stamp,
          author: { kind: message.author },
          idempotency_key: message.key ?? null,
        })),
      },
    };

    this.afterShown.shift()?.();

    return value;
  }

  private since(thread: string, marks: ReadonlyMap<string, number>) {
    const mark = marks.get(thread) ?? 0;

    return (this.threads.get(thread) ?? []).some(
      (message) => message.author !== "person" && message.stamp > mark,
    );
  }

  /** Whether a card in the thread still waits for him: it's listed as waiting, archived before or not. */
  asking(thread: string) {
    return (this.threads.get(thread) ?? []).some((message) =>
      message.questions.some(
        (question) => question.state === "open" || question.state === "picked",
      ),
    );
  }

  /** He archives a thread in his window, unarchiving it first when it was before. */
  archiveByHand(thread: string) {
    // What goes wrong is the door's calls, not his
    const faults = this.archiveFaults.splice(0);

    this.resolvedAt.delete(thread);
    this.threadCommand("archive", thread);
    this.archiveFaults.push(...faults);
  }

  /** `plannotator inbox threads <verb> <thread> --json`. */
  threadCommand(verb: string, thread: string) {
    const fail = (code: string, message: string) => ({
      exit: 1,
      out: "",
      err: JSON.stringify({ error: { code, message } }),
    });

    if (!this.threadCommands)
      return {
        exit: 1,
        out: "",
        err: "Unknown inbox option: threads\nRun 'plannotator inbox --help' for usage.",
      };

    if (!this.up) return fail("inbox_off", "The Inbox is off");

    const messages = this.threads.get(thread);

    if (messages === undefined)
      return fail("thread_not_found", `No thread ${thread}.`);

    const newest = messages.at(-1)?.stamp ?? 0;
    let changed: boolean | undefined;
    let state = "new";

    if (verb === "read") {
      if (this.archived.has(thread))
        return fail(
          "thread_resolved",
          "This thread is archived; unarchive it first.",
        );

      if (this.readFaults > 0) {
        this.readFaults -= 1;

        return fail("inbox_no_answer", "Plannotator Inbox gave no answer.");
      }

      this.readTo.set(thread, newest);
      this.putAway.set(thread, newest);
    } else if (verb === "unread") {
      const latest = messages.findLast((each) => each.author !== "person");

      this.readTo.set(thread, (latest?.stamp ?? 1) - 1);
    } else if (verb === "archive") {
      const fault = this.archiveFaults.shift();

      if (fault !== undefined) this.faulted.push(thread);

      if (fault === "refused")
        return fail("inbox_no_answer", "Plannotator Inbox gave no answer.");

      if (fault === undefined) {
        state = "archived";

        if (this.resolvedAt.has(thread)) changed = false;
        else {
          this.resolvedAt.set(thread, this.now + this.next());
          this.putAway.set(thread, newest);

          for (const question of messages.flatMap((each) => each.questions))
            if (question.state === "open" || question.state === "picked") {
              question.state = "closed";
              question.answer = undefined;
            }
        }
      }
    } else return fail("usage", `Unknown threads command: ${verb}`);

    return {
      exit: 0,
      out: JSON.stringify({
        ok: true,
        ...(changed !== undefined && { changed }),
        thread: {
          id: thread,
          state,
          unread: this.unseen(thread).length > 0,
        },
      }),
      err: "",
    };
  }

  /** Every listing of a session's threads in a folder that reached the Inbox, answered or not, in the watcher run (`epoch`) that asked. */
  readonly listings: Array<{
    readonly session: string;
    readonly root: string;
    readonly at: number;
    readonly up: boolean;
    readonly epoch: number;
  }> = [];
  /** Which run of the watcher is asking: the model moves it on at a restart. */
  epoch = 0;
  private id(prefix: string) {
    this.counter += 1;

    return `${prefix}_${String(this.counter).padStart(6, "0")}`;
  }

  /** A session posts a new thread with the Inbox's own tool, outside the door; an empty one is a script, which names none. */
  postAs(session: string, root: string, subject: string) {
    const message: FakeMessage = {
      id: this.id("msg"),
      author: "agent",
      body: subject,
      replyTo: undefined,
      at: this.now,
      stamp: this.next(),
      questions: [],
      key: undefined,
      ...(session !== "" && { session }),
    };

    this.threads.set(message.id, [message]);
    this.posters.set(message.id, { session, root });

    if (!this.roots.includes(root)) this.roots.push(root);

    return message.id;
  }

  /** A session writes in a thread with the Inbox's own tool, as an answer or not. `root` is the folder it did so from, when that isn't the thread's own. */
  postIn(thread: string, session: string, body: string, root?: string) {
    const message: FakeMessage = {
      id: this.id("msg"),
      author: "agent",
      body,
      replyTo: this.threads.get(thread)?.at(-1)?.id,
      at: this.now,
      stamp: this.next(),
      questions: [],
      key: undefined,
      session,
    };

    this.threads.get(thread)?.push(message);

    if (root !== undefined) {
      this.joined.set(thread, [
        ...(this.joined.get(thread) ?? []),
        { session, root },
      ]);

      if (!this.roots.includes(root)) this.roots.push(root);
    }

    return message;
  }

  /** A script writes in a thread with `plannotator inbox call`, which names no session. */
  scriptIn(thread: string, body: string) {
    const message: FakeMessage = {
      id: this.id("msg"),
      author: "agent",
      body,
      replyTo: this.threads.get(thread)?.[0]?.id,
      at: this.now,
      stamp: this.next(),
      questions: [],
      key: undefined,
    };

    this.threads.get(thread)?.push(message);

    return message;
  }

  /** The live Inbox's rule (0.29.54, `owedToAnother`) for whose a reply of his is. */
  private owedToAnother(
    list: ReadonlyArray<FakeMessage>,
    reply: FakeMessage,
    caller: string | undefined,
  ) {
    const asked = list.find((each) => each.id === reply.replyTo);

    if (asked?.author !== "agent") return false;

    const bare = (session: string | undefined) =>
      session?.slice(session.lastIndexOf(":") + 1);

    if (bare(asked.session) === bare(caller)) return false;

    return (
      asked.session !== undefined ||
      list.some(
        (each) =>
          each.author === "agent" && bare(each.session) === bare(caller),
      )
    );
  }

  private find(message: string) {
    for (const [thread, list] of this.threads)
      if (list.some((each) => each.id === message)) return thread;

    return undefined;
  }

  private messageOf(id: string) {
    for (const list of this.threads.values()) {
      const found = list.find((each) => each.id === id);

      if (found !== undefined) return found;
    }

    return undefined;
  }

  /** When the thread was archived, as the Inbox shows it. */
  private resolvedTime(thread: string): string | null {
    const resolved = this.resolvedAt.get(thread);

    return resolved === undefined ? null : new Date(resolved).toISOString();
  }

  /** The agent asks a question on its newest message of a thread. */
  ask(thread: string, key: string) {
    const asking = this.threads
      .get(thread)
      ?.findLast((each) => each.author === "agent");

    asking?.questions.push({ key, state: "open", answer: undefined });

    return asking;
  }

  private questionOf(thread: string, key: string, otherwise: FakeMessage) {
    const found = this.threads
      .get(thread)
      ?.flatMap((message) => message.questions)
      .find((question) => question.key === key);

    if (found !== undefined) return found;

    const made: FakeQuestion = { key, state: "open", answer: undefined };

    otherwise.questions.push(made);

    return made;
  }

  /** He picks another answer on a question he had already picked on, without sending it. */
  repick(thread: string, key: string, text: string) {
    const question = this.threads
      .get(thread)
      ?.flatMap((message) => message.questions)
      .find((each) => each.key === key);

    if (question === undefined) return;

    question.state = "picked";
    question.answer = text;
    question.revision = (question.revision ?? 1) + 1;
  }

  /**
   * He writes in a thread, under its newest message unless `replyTo` says
   * otherwise. `answers` are questions he sends an answer to with the reply
   * (made on the message he replies to when the thread has none by that
   * key); `drafts` are ones he has picked but not sent.
   */
  person(
    thread: string,
    body: string,
    answers: Record<string, string> = {},
    options: {
      readonly replyTo?: string;
      readonly drafts?: Record<string, string>;
    } = {},
  ) {
    const list = this.threads.get(thread);

    if (list === undefined) return undefined;

    const newest = list.at(-1);
    const replyTo = options.replyTo ?? newest?.id;
    const under = list.find((each) => each.id === replyTo) ?? newest;

    for (const [key, text] of Object.entries(options.drafts ?? {})) {
      if (under === undefined) break;

      const question = this.questionOf(thread, key, under);

      question.state = "picked";
      question.answer = text;
    }

    const id = this.id("msg");

    for (const [key, text] of Object.entries(answers)) {
      if (under === undefined) break;

      const question = this.questionOf(thread, key, under);

      question.state = "closed";
      question.answer = text;
      question.sentBy = id;
    }

    const message: FakeMessage = {
      id,
      author: "person",
      body,
      replyTo,
      at: this.now,
      stamp: this.next(),
      questions: [],
      key: undefined,
    };

    list.push(message);
    this.readBySession.delete(thread);

    return message;
  }

  /** A Tidy's copy in a thread: a note that reads as his message but is no reply. */
  tidyCopy(thread: string, body: string) {
    this.threads.get(thread)?.push({
      id: this.id("msg"),
      author: "person",
      body,
      replyTo: undefined,
      at: this.now,
      stamp: this.next(),
      questions: [],
      key: undefined,
      tidy: "tdy_1",
    });
  }

  /** He gives his verdict on a guided review: a reply to it that carries `review_verdict` in a full read. */
  review(thread: string, of: string, verdict: string, body: string) {
    const message = this.person(thread, body, {}, { replyTo: of });

    if (message !== undefined) message.verdict = { of, verdict };

    return message;
  }

  /** What the Inbox does with one `inbox call`: stdout, or a refusal. `peek` is the mark a read of one thread with no session carries, which settles nothing. */
  call(
    action: string,
    input: CallInput,
    session?: string,
    peek = false,
  ): { exit: number; out: string; err: string } {
    const refuse = (text: string) => ({ exit: 1, out: "", err: text });

    const ok = (value: Schema.Json) => ({
      exit: 0,
      out: JSON.stringify(value),
      err: "",
    });

    // As the live Inbox: the guide's files are the patch's, exactly
    if (action === "submit_guide") {
      const named = Option.match(decodeGuideFiles(input.guide), {
        onNone: () => undefined,
        onSome: (guide) =>
          [
            ...guide.sections.flatMap((section) =>
              section.diffs.map((diff) => diff.file),
            ),
            ...(guide.unplacedFiles ?? []),
          ].toSorted(),
      });

      const patched = [
        ...(input.patch ?? "").matchAll(/^diff --git a\/(.+) b\/\1$/gm),
      ]
        .map((found) => found[1] ?? "")
        .toSorted();

      if (named === undefined || named.join("\n") !== patched.join("\n"))
        return refuse(
          `invalid_guide: the guide's files (${named?.join(", ") ?? "none"}) are not the patch's (${patched.join(", ")})`,
        );

      const { guide, patch, review, ...rest } = input;

      const answer = this.call("send_message", rest, session, peek);

      if (answer.exit === 0) {
        const made = decodeJson(answer.out);

        const id =
          Predicate.isObject(made) && Predicate.isString(made.message_id)
            ? made.message_id
            : "";

        // A repeated key answers the first guide, which is already recorded
        if (!this.guides.some((each) => each.message === id))
          this.guides.push({
            message: id,
            guide,
            patch: patch ?? "",
            review: review === true,
          });
      }

      return answer;
    }

    if (action === "read_thread" && input.thread_id === undefined)
      this.listings.push({
        session: session ?? "",
        root: input.project_path ?? "",
        at: this.now,
        up: this.up,
        epoch: this.epoch,
      });

    if (!this.up) return refuse("inbox_off: The Inbox is off");

    if (action === "send_message") {
      const key = input.idempotency_key;
      const body = input.body ?? "";
      const replyTo = input.reply_to;

      if (key?.startsWith("withdraw:")) this.beforeClosing.shift()?.();

      const known = key === undefined ? undefined : this.keyed.get(key);

      const signature = JSON.stringify([
        body,
        replyTo ?? null,
        input.supersedes ?? null,
        input.subject ?? null,
      ]);

      this.posts.push({ key, fresh: known === undefined });

      if (known !== undefined)
        return known.signature === signature
          ? ok({ message_id: known.message, thread_id: known.thread })
          : refuse(
              "idempotency_conflict: that idempotency_key was used with a different body, reply_to, subject or supersedes; send it with the same parameters, or use a new key",
            );

      const asks = asksOf(body);

      // As the live Inbox: a message that is only a question already asked
      // in its thread (not replaced) isn't posted, and says so in its answer
      if (
        input.supersedes === undefined &&
        replyTo !== undefined &&
        asks !== undefined &&
        body.replace(/^:::question[\s\S]*?^:::\s*$/gm, "").trim().length <= 400
      ) {
        const into = this.find(replyTo);

        const earlier = this.threads
          .get(into ?? "")
          ?.findLast(
            (message) =>
              message.author === "agent" &&
              message.asks === asks &&
              message.questions.some(
                (question) => question.state !== "replaced",
              ),
          );

        if (into !== undefined && earlier !== undefined)
          return ok({
            thread_id: into,
            posted: false,
            asked_before: earlier.questions.map(
              (question) => `${earlier.id}/${question.key}`,
            ),
            kind: "repeat",
          });
      }

      const replaced: Array<FakeQuestion> = [];

      if (input.supersedes !== undefined) {
        if (
          !Array.isArray(input.supersedes) ||
          !input.supersedes.every(Predicate.isString)
        )
          return refuse(
            "validation_error: supersedes must be a list of message ids",
          );

        // As the live Inbox: a plain message id refuses a card with any
        // question he has picked on (his pick may still be sent), whatever
        // else is named with it; so does the plain `<message>/<key>` of a
        // picked question, and a `<message>/<key>@<n>` for a pick he has
        // since changed. The refusal names every such question with the
        // `<message>/<key>@<n>` id that replaces it on purpose, and lists the
        // card's open questions; that id, or the plain `<message>/<key>` for
        // one not picked on, is what a withdrawal sends instead of the
        // message's id.
        const refusePicked = (
          message: FakeMessage,
          picked: ReadonlyArray<FakeQuestion>,
        ) => {
          const named = picked
            .map(
              (question) =>
                `supersedes ${message.id}: the person has picked "${question.answer ?? "an answer"}" on ${message.id}/${question.key} and it may still be sent, so it was not replaced. Send what you meant to add as a reply in this thread instead: reply_to ${message.id}, without supersedes. Only if your work changed the question so that pick no longer fits, replace it on purpose with supersedes ["${message.id}/${question.key}@${question.revision ?? 1}"].`,
            )
            .join(" ");

          const open = message.questions
            .filter(
              (question) =>
                question.state === "open" || question.state === "picked",
            )
            .map((question) => `${message.id}/${question.key} (prompt)`)
            .join("; ");

          const refusal = refuse(
            `invalid_supersedes: ${named} Nothing was sent. Open questions in this thread: ${open}.`,
          );

          // He may pick again while the door is on its way back with the id
          this.afterPickedRefusal.shift()?.();

          return refusal;
        };

        const ids = input.supersedes.filter(Predicate.isString);

        for (const id of ids) {
          const [messageId = "", rest] = id.split("/");
          const message = this.messageOf(messageId);

          if (message === undefined) continue;

          const [key, revision] = rest?.split("@") ?? [];

          const picked = message.questions.filter(
            (question) =>
              question.state === "picked" &&
              (key === undefined ||
                (question.key === key &&
                  (revision === undefined ||
                    String(question.revision ?? 1) !== revision))),
          );

          if (picked.length > 0) return refusePicked(message, picked);

          replaced.push(
            ...message.questions.filter(
              (question) =>
                (key === undefined || question.key === key) &&
                (question.state === "open" || question.state === "picked"),
            ),
          );
        }

        if (replaced.length === 0)
          return refuse(
            `invalid_supersedes: ${input.supersedes.join(", ")} can't be superseded.${padding}`,
          );
      }

      let thread: string | undefined;

      if (replyTo !== undefined) {
        thread = this.find(replyTo);

        if (thread === undefined)
          return refuse("not_found: no message " + replyTo);
      } else if (input.subject === undefined)
        return refuse("validation_error: needs a subject or reply_to");

      const message: FakeMessage = {
        id: this.id("msg"),
        author: "agent",
        body,
        replyTo,
        at: this.now,
        stamp: this.next(),
        questions: [],
        key,
        ...(input.agent_name !== undefined && { name: input.agent_name }),
        ...(session !== undefined && { session }),
        ...(asks !== undefined && { asks }),
      };

      thread ??= message.id;

      if (input.project_path !== undefined && !this.threads.has(thread))
        this.filed.set(thread, input.project_path);

      const list = this.threads.get(thread) ?? [];

      this.threads.set(thread, list);
      list.push(message);

      for (const question of replaced) question.state = "replaced";

      // The live Inbox makes a question of a message's question block
      if (body.includes(":::question"))
        message.questions.push({
          key: `q-${message.id}`,
          state: "open",
          answer: undefined,
        });

      if (key !== undefined)
        this.keyed.set(key, { thread, message: message.id, signature });

      if (this.dropReplies > 0) {
        this.dropReplies -= 1;

        return refuse("inbox_off: the link dropped before the answer");
      }

      return ok({ message_id: message.id, thread_id: thread });
    }

    if (action === "read_thread" && input.thread_id === undefined) {
      if (input.project_path === undefined)
        return refuse("validation_error: a listing needs a project");

      if (this.absent.has(input.project_path))
        return refuse("validation_error: project_path: no such folder.");

      const rows = [...this.threads].flatMap(([id, all]) => {
        const poster = this.posters.get(id);
        const list = all.filter((each) => each.tidy === undefined);

        if (
          !(
            (session === undefined || poster?.session === session) &&
            poster?.root === input.project_path
          ) &&
          !this.joined
            .get(id)
            ?.some(
              (each) =>
                each.session === session && each.root === input.project_path,
            )
        )
          return [];

        return [
          {
            thread_id: id,
            subject: list[0]?.body ?? "",
            // As the live Inbox: unread until a session reads the thread, whoever
            // wrote after him, and only to a caller the reply isn't owed by
            // another: one under another session's message, or under a
            // script's in a thread the caller wrote in, isn't unread to it
            unread:
              !this.readBySession.has(id) &&
              list.some(
                (each) =>
                  each.author === "person" &&
                  !this.owedToAnother(list, each, session),
              ),
            last_person_message_id:
              list.findLast((each) => each.author === "person")?.id ?? null,
            last_person_at: (() => {
              const last = list.findLast((each) => each.author === "person");

              return last === undefined
                ? null
                : new Date(last.at).toISOString();
            })(),
          },
        ];
      });

      const tidy = this.tidies.get(session ?? "");

      this.tidies.delete(session ?? "");

      return ok({
        threads: rows.slice(0, input.limit ?? 20),
        total: rows.length,
        ...(tidy !== undefined && { tidy }),
      });
    }

    if (action === "read_thread") {
      const thread = this.threads.get(input.thread_id ?? "");

      if (thread === undefined) return refuse("not_found: no such thread");

      // As the live Inbox: a session reading a thread settles its unread
      // replies, and so does a read with no session that isn't marked as a
      // peek; the door's own read is one, and leaves them unread
      if (input.thread_id !== undefined && (session !== undefined || !peek))
        this.readBySession.add(input.thread_id);

      const after = input.after;

      const full = input.format === "full";

      // As the live Inbox: a full read is every message, whatever `after`
      // and `limit` ask for
      const from =
        after === undefined || full
          ? 0
          : thread.findIndex((each) => each.id === after) + 1;

      const limit = full ? thread.length : (input.limit ?? thread.length);

      const shown = thread.slice(from).slice(-limit);
      const inline = new Set(shown.map((message) => message.id));

      const wire = (question: FakeQuestion) => ({
        key: question.key,
        state: question.state,
        ...(question.answer !== undefined && {
          answer: { selected: [question.answer] },
        }),
        ...(question.sentBy !== undefined && {
          sent_reply_id: question.sentBy,
        }),
      });

      const result = ok({
        url: `${this.address}#thread=${input.thread_id}`,
        thread: {
          thread_id: thread[0]?.id ?? "",
          resolved_at: this.resolvedTime(input.thread_id ?? ""),
          messages: shown.map((message) => ({
            id: message.id,
            author: {
              kind: message.author,
              name: message.name ?? null,
              ...(full && { session: message.session ?? null }),
            },
            created_at: new Date(this.timeOf(message)).toISOString(),
            reply_to: message.replyTo ?? null,
            body: message.body,
            ...(full && { idempotency_key: message.key ?? null }),
            ...(full &&
              message.delivery !== undefined && { delivery: message.delivery }),
            ...(full &&
              message.author === "person" &&
              this.readers.has(message.id) && {
                read_by_agent: {
                  session: this.readers.get(message.id) || null,
                },
              }),
            ...(full &&
              message.to !== undefined && { to: { session: message.to } }),
            ...(full &&
              message.tidy !== undefined && { tidy: { id: message.tidy } }),
            ...(full &&
              message.verdict !== undefined && {
                review_verdict: { ...message.verdict, comments: 0 },
              }),
            ...(message.questions.length > 0 && {
              questions: message.questions.map(wire),
            }),
          })),
          // As the live Inbox does: the questions of messages the window
          // leaves out, each with the id of the message that asked it.
          // The ones still open are also listed as `open_questions`, which is
          // all 0.29.62 lists them as
          ...(thread.some((message) => !inline.has(message.id)) &&
            (() => {
              const outside = thread.flatMap((message) =>
                inline.has(message.id)
                  ? []
                  : message.questions.map((question) => ({
                      message_id: message.id,
                      ...wire(question),
                    })),
              );

              return {
                questions: outside,
                open_questions: outside.filter(
                  ({ state }) => state === "open" || state === "picked",
                ),
              };
            })()),
        },
      });

      for (const message of shown)
        // A read with no session is recorded too, and a session's later one
        // takes its place
        if (message.author === "person" && !this.readers.get(message.id))
          this.readers.set(message.id, session ?? "");

      return result;
    }

    if (action === "resolve_message") {
      const target = input.message_id ?? "";
      const thread = this.threads.has(target) ? target : this.find(target);

      if (thread === undefined) return refuse("not_found: no such thread");

      this.resolves.push({ thread, resolved: input.resolved !== false });

      // 0.29.62 puts it in Done and archives nothing
      if (this.threadCommands)
        return ok({
          thread: { thread_id: thread, resolved_at: this.resolvedTime(thread) },
          done: input.resolved !== false,
        });

      // As an older Inbox: resolving a thread that already has a time it was
      // archived at changes nothing, even when a message came after it
      if (input.resolved === false) this.resolvedAt.delete(thread);
      else if (!this.resolvedAt.has(thread))
        this.resolvedAt.set(thread, this.now + this.next());

      return ok({ thread_id: thread, resolved: input.resolved !== false });
    }

    return refuse(`unknown_action: ${action}`);
  }

  /** What the Inbox's window routes (`/api/inbox/projects`, `/api/inbox/threads`) answer with; when they don't give an answer the door can use, it asks the command. */
  routes: "answer" | "missing" | "malformed" | "wrong shape" = "answer";
  /** The threads the window's list holds, by section, and the computers it names. */
  readonly sections: Array<Schema.Json> = [];
  readonly computers: Array<Schema.Json> = [];
  /** The port the Inbox's registry names, which the HTTP side answers on. */
  port = 41234;
  /** Whether the list of what waits never answers. */
  listHangs = false;
  /** Whether `plannotator inbox --background` brings a stopped Inbox up. */
  startable = false;
  /** How many times the door started the Inbox. */
  started = 0;
  /** What the door ran `plannotator` for, as the words after its name. */
  readonly commands: Array<string> = [];
  /** The folder holding the registry while a runtime is open. */
  private dir: string | undefined;

  private route(target: string) {
    const json = (value: Schema.Json) => ({
      status: 200,
      type: "application/json",
      text: JSON.stringify(value),
    });

    const opened = /^\/api\/inbox\/threads\/(msg_[^/?]+)$/.exec(target)?.[1];

    // The door leaves archived threads out of the list of what waits
    const listed =
      /^\/api\/inbox\/threads\?machines=1&archived=(include|exclude)$/.test(
        target,
      );

    const isRoute =
      opened !== undefined || target === "/api/inbox/projects" || listed;

    if (isRoute && this.routes === "malformed")
      return { status: 200, type: "application/json", text: "{not json" };

    if (isRoute && this.routes === "wrong shape")
      return { status: 200, type: "application/json", text: '{"nope":true}' };

    if (this.routes === "answer" && opened !== undefined) {
      const value = this.shown(opened);

      if (value !== undefined) return json(value);
    }

    if (this.routes === "answer" && target === "/api/inbox/projects")
      return json({
        projects: this.roots.map((root) => ({ id: `prj_${root}`, root })),
        cursor: "c",
        serverSession: "s",
      });

    // One group of agents for each computer, the live ones and the ones that ended
    if (this.routes === "answer" && listed)
      return json({
        agents: [
          {
            machine: "ibx_self",
            agents: [...this.live].map((id) => ({
              id,
              session: id,
              live: true,
            })),
          },
          {
            machine: "ibx_other",
            agents: [{ id: "ses_ended", session: "ses_ended", live: false }],
          },
        ],
        sections: this.sections,
        machines: this.computers,
      });

    return { status: 404, type: "application/json", text: "{}" };
  }

  /**
   * The Inbox over loopback HTTP, as the live one answers: `POST /mcp` takes a
   * JSON-RPC `tools/call` and answers it as an event stream, the result as
   * `structuredContent` or a refusal as `isError` text, and the window's two
   * routes answer `GET`. Nothing answering (an Inbox that's down, or another
   * port than the registry's) is `undefined`, as a refused connection is.
   */
  http(method: string, url: URL, body: string) {
    if (url.port !== String(this.port)) return undefined;

    if (method === "GET")
      return this.up ? this.route(`${url.pathname}${url.search}`) : undefined;

    const { params } = decodeMcp(body);

    const {
      agent_session: session,
      project_path: folder,
      ...input
    } = params.arguments;

    // As the Inbox files a thread under the worker's own folder when the door names none
    const named = folder === process.cwd() ? undefined : folder;

    const answer = this.call(
      params.name,
      { ...input, ...(named !== undefined && { project_path: named }) },
      session,
      params._meta?.["ai.plannotator/inbox-peek"] === true,
    );

    if (!this.up) return undefined;

    const result =
      answer.exit === 0
        ? {
            content: [{ type: "text", text: answer.out }],
            structuredContent: decodeJson(answer.out),
          }
        : { content: [{ type: "text", text: answer.err }], isError: true };

    return {
      status: 200,
      type: "text/event-stream",
      text: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`,
    };
  }

  /** The registry the Inbox keeps while it runs, or none once it's gone. */
  register(running = true) {
    if (this.dir === undefined) return;

    const file = `${this.dir}/inbox/inbox.json`;

    if (running) writeFileSync(file, JSON.stringify({ v: 1, port: this.port }));
    else rmSync(file, { force: true });
  }

  /** The Inbox restarts on another port, which its registry says. */
  moveTo(port: number) {
    this.port = port;
    this.register();
  }

  private registry() {
    return Effect.gen({ self: this }, function* () {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "upkeep-inbox-",
      });

      yield* fs.makeDirectory(`${dir}/inbox`, { recursive: true });

      this.dir = dir;
      this.register();

      return ConfigProvider.fromUnknown({ PLANNOTATOR_DATA_DIR: dir });
    });
  }

  /**
   * What the door runs against: the Inbox over HTTP, with a registry in a
   * folder of its own that `PLANNOTATOR_DATA_DIR` names, and `plannotator`
   * itself, for what the HTTP side doesn't answer, through a stand-in
   * `ChildProcessSpawner`.
   */
  readonly layer = Layer.mergeAll(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) => {
        const text = Predicate.isTagged(request.body, "Uint8Array")
          ? new TextDecoder().decode(request.body.body)
          : "";

        if (this.listHangs && url.search.endsWith("archived=exclude"))
          return Effect.never;

        const answer = this.http(request.method, url, text);

        return answer === undefined
          ? Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: "Unable to connect: connection refused",
                }),
              }),
            )
          : Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(answer.text, {
                  status: answer.status,
                  headers: { "content-type": answer.type },
                }),
              ),
            );
      }),
    ),
    ConfigProvider.layerAdd(this.registry(), { asPrimary: true }),
    Layer.suspend(() => this.spawner),
  );

  /** The `ChildProcessSpawner` the door runs `plannotator` through. */
  readonly spawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const words = ChildProcess.isStandardCommand(command)
          ? command.args.map((word) =>
              Predicate.isString(word) ? word : Redacted.value(word),
            )
          : [];

        this.commands.push(words.join(" "));

        // `inbox --background`, `inbox projects --json`, `inbox agents list --all --json`, `inbox threads <verb> <thread> --json`, or `inbox call [--session <id>] <action> <json>`
        const named = words[2] === "--session";
        const session = named ? words[3] : undefined;
        const [action = "", json = "{}"] = words.slice(named ? 4 : 2);

        const off = { exit: 1, out: "", err: "inbox_off: The Inbox is off" };

        const listing = (value: Record<string, ReadonlyArray<unknown>>) =>
          this.up ? { exit: 0, out: JSON.stringify(value), err: "" } : off;

        const answerFor = () => {
          if (words[1] === "--background") {
            this.started += 1;

            if (this.startable) {
              this.up = true;
              this.register();
            }

            return { exit: 0, out: "", err: "" };
          }

          if (words[1] === "agents")
            return listing({
              agents: [...this.live].map((id) => ({ id, live: true })),
            });

          if (words[1] === "projects")
            return listing({ projects: this.roots.map((root) => ({ root })) });

          if (words[1] === "threads")
            return this.threadCommand(words[2] ?? "", words[3] ?? "");

          const input = decodeInput(json);

          // As the command marks a read of one thread made with no session
          return this.call(
            action,
            input,
            session,
            session === undefined && input.thread_id !== undefined,
          );
        };

        const answer = answerFor();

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

const decodeProfile = Schema.decodeUnknownSync(Profile);
const decodeSession = Schema.decodeUnknownSync(SessionId);

/** A session of this machine, as the server lists it. */
export const sessionOf = (
  id: string,
  options: {
    readonly role: Session["role"];
    readonly state: Session["state"];
    readonly directory: string;
    readonly endedAt?: number;
    readonly machine?: string;
    readonly coordinator?: string;
  },
): Session => ({
  id: decodeSession(id),
  title: id,
  role: options.role,
  owner: {
    coordinator:
      options.coordinator === undefined
        ? general
        : CoordinatorId.make(options.coordinator),
  },
  why: "a test",
  profile: decodeProfile("test/model"),
  machine:
    options.machine === undefined ? machine : MachineId.make(options.machine),
  runner: "headless",
  directory: options.directory,
  state: options.state,
  startedAt: DateTime.makeUnsafe(0),
  ...(options.endedAt !== undefined && {
    endedAt: DateTime.makeUnsafe(options.endedAt),
  }),
});

const unused = () => Effect.die("not used");

const decodeHeldItem = Schema.decodeUnknownSync(HeldItemSchema);
const decodeDetail = Schema.decodeUnknownSync(ReviewDetailSchema);

/** A held review item and its change, for `Server.held`. */
export const reviewOf = (
  id: string,
  options: {
    readonly choices: ReadonlyArray<string>;
    readonly diff?: string;
    readonly kind?: string;
    readonly reviewNotes?: string;
  },
) => ({
  item: decodeHeldItem({
    id,
    kind: options.kind ?? "review",
    coordinator: "general",
    title: "Fix the thing",
    summary: "The fix is ready",
    choices: options.choices.map((choice) => ({ id: choice, label: choice })),
    about: {},
    urgent: false,
    area: "personal",
    state: "open",
    createdAt: "2026-03-10T12:00:00.000Z",
  }),
  detail: decodeDetail({
    repo: "timmo001/upkeep",
    branch: "main",
    base: "abc",
    commits: [{ sha: "def", subject: "Narrow the type" }],
    patch: "From def\n",
    agentSummary: "Narrowed the type",
    ...(options.diff !== undefined && { diff: options.diff }),
    ...(options.reviewNotes !== undefined && {
      reviewNotes: options.reviewNotes,
    }),
  }),
});

export class Server {
  /** The threads Upkeep sent into through this door. */
  readonly threads = new Set<string>();
  /** The subjects of those that need one. */
  readonly subjects = new Map<string, string>();
  /** The threads a reply made a row for, as the real server does, titled by their own id. */
  readonly adopted = new Set<string>();
  /** The Inbox address the watcher gave on each pass. */
  readonly addresses: Array<string | undefined> = [];
  /** The sessions on this machine. */
  sessions: Array<Session> = [];
  /** The session each coordinator is now, by coordinator. */
  readonly current = new Map<string, string>();
  readonly wakes: Array<{ session: string; message: string | undefined }> = [];
  /** How many wakes still fail. */
  failWake = 0;
  readonly ingested: Array<Ingested> = [];
  /** Each list of what waits the watcher sent. */
  readonly reports: Array<ReportWaiting> = [];
  /** Whether a list is refused, as an older server does. */
  refusesReports = false;
  /** The held items the door may read, by id: the item and its stored change. */
  readonly held = new Map<
    string,
    { readonly item: HeldItem; readonly detail: ReviewDetail | null }
  >();
  /** How many of the next ingests of a reply found under a session die before recording anything. */
  failIngest = 0;
  /** How many ingests have died. */
  failures = 0;
  private readonly seen = new Set<string>();

  readonly layer = Layer.mergeAll(
    Layer.succeed(
      InboxService,
      InboxService.of({
        doors: () => Effect.succeed([]),
        setPrimary: () => Effect.die("not used"),
        send: () => Effect.die("not used"),
        sendHeld: () => Effect.die("not used"),
        withdraw: () => Effect.die("not used"),
        ingest: (reply) =>
          Effect.suspend((): Effect.Effect<Routed> => {
            if (reply.session !== undefined && this.failIngest > 0) {
              this.failIngest -= 1;
              this.failures += 1;

              return Effect.die("The server dropped the ingest");
            }

            const duplicate = this.seen.has(reply.message);

            this.seen.add(reply.message);

            if (!this.threads.has(reply.thread)) this.adopted.add(reply.thread);

            const routed: Routed = duplicate
              ? Routed.cases.Duplicate.make({ message: reply.message })
              : Routed.cases.Coordinator.make({ coordinator: general });

            this.ingested.push({ reply, routed });

            return Effect.succeed(routed);
          }),
        markHandled: () => Effect.die("not used"),
        report: (input) =>
          Effect.suspend(() =>
            this.refusesReports
              ? Effect.die("Unknown request tag: inbox.report")
              : Effect.sync(() => void this.reports.push(input)),
          ),
        waiting: () => Effect.die("not used"),
        threads: (filter) =>
          Effect.sync(() => {
            this.addresses.push(filter.answeredAt?.url);

            return [
              ...[...this.threads].map((id) => ({
                id: decodeThread(id),
                subject: this.subjects.get(id) ?? "s",
                door: machine,
              })),
              ...[...this.adopted].map((id) => ({
                id: decodeThread(id),
                subject: id,
                door: machine,
              })),
            ];
          }),
      } satisfies InboxInterface),
    ),
    Layer.succeed(
      HeldService,
      HeldService.of({
        hold: unused,
        settlePull: unused,
        pullFills: unused,
        get: ({ held }) =>
          Effect.suspend(() => {
            const found = this.held.get(held);

            return found === undefined
              ? Effect.fail(new HeldNotFound({ held }))
              : Effect.succeed(found.item);
          }),
        list: unused,
        answer: unused,
        withdraw: unused,
        detail: ({ held }) =>
          Effect.suspend(() => {
            const found = this.held.get(held);

            return found === undefined
              ? Effect.fail(new HeldNotFound({ held }))
              : Effect.succeed(found.detail);
          }),
        inboxPayload: unused,
        markSent: unused,
        asked: unused,
        settled: unused,
        records: unused,
        standing: unused,
        removeStanding: unused,
        changes: () => Stream.die("not used"),
      } satisfies HeldInterface),
    ),
    Layer.succeed(
      SessionsService,
      SessionsService.of({
        start: unused,
        get: ({ session }) =>
          Effect.suspend(() => {
            const found = this.sessions.find((each) => each.id === session);

            return found === undefined
              ? Effect.fail(new SessionNotFound({ session }))
              : Effect.succeed(found);
          }),
        list: () => Effect.sync(() => this.sessions),
        ownerOf: unused,
        subagentModels: unused,
        link: unused,
        wake: ({ session, message }) =>
          Effect.suspend(() => {
            if (this.failWake > 0) {
              this.failWake -= 1;

              return Effect.die("no wake");
            }

            this.wakes.push({ session, message });

            return Effect.void;
          }),
        compact: unused,
        fresh: unused,
        end: unused,
        interrupt: unused,
        rename: unused,
        focus: unused,
        models: unused,
        setModel: unused,
        observe: unused,
        failed: unused,
        scriptStuck: unused,
        nudgeFailed: unused,
        leftOvers: unused,
        stopLeft: unused,
        recordMedia: unused,
        transcript: unused,
        message: unused,
        follow: () => Stream.die("not used"),
        say: unused,
        catalog: unused,
        command: unused,
        search: unused,
        changes: () => Stream.die("not used"),
      } satisfies SessionsInterface),
    ),
    Layer.succeed(
      CoordinatorsService,
      CoordinatorsService.of({
        list: unused,
        get: ({ coordinator }) =>
          Effect.suspend(() => {
            const session = this.current.get(coordinator);

            return session === undefined
              ? Effect.fail(new CoordinatorNotFound({ coordinator }))
              : Effect.succeed({
                  id: coordinator,
                  name: coordinator,
                  description: "",
                  remit: {
                    repos: [],
                    ownerGlobs: [],
                    paths: [],
                    machines: [],
                    topics: [],
                  },
                  session: decodeSession(session),
                  state: "active" as const,
                });
          }),
        create: unused,
        update: unused,
        route: unused,
        send: unused,
        reply: unused,
        accept: unused,
        decline: unused,
        markRead: unused,
        messages: unused,
        brief: unused,
        attachSession: unused,
        freshSession: unused,
        sleep: unused,
        checkpoint: unused,
        status: unused,
        retire: unused,
        changes: () => Stream.die("not used"),
      } satisfies CoordinatorsInterface),
    ),
  );
}
