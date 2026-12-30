/**
 * The door and its watcher against an in-memory Inbox that refuses what the
 * live one does: a retried send into a thread (its key must keep its
 * `reply_to`), a withdraw (`supersedes` is a list, and a refusal's code
 * survives a long message), and the answers on his replies (sent ones only,
 * across messages, each passed once).
 */
import { beforeEach, expect, test } from "bun:test";
import {
  KeyedInboxSend,
  InboxWithdraw,
  type InboxSent,
} from "@upkeep/api/channel";
import {
  ConfigProvider,
  Context,
  Effect,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { BunServices } from "@effect/platform-bun";
import { layerOf } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { Door } from "../runtime/Ports.ts";
import { layer as doorLayer } from "./Door.ts";
import { FakeInbox, Server, machine, reviewOf, sessionOf } from "./testing.ts";
import { mergeTidies } from "./tidy.ts";
import {
  answerText,
  make as makeWatcher,
  layer as watcherLayer,
} from "./Watcher.ts";

const start = Date.parse("2026-03-10T12:00:00Z");

const decodeSend = Schema.decodeUnknownSync(KeyedInboxSend);
const decodeWithdraw = Schema.decodeUnknownSync(InboxWithdraw);

const warned: Array<string> = [];
const noted: Array<string> = [];

const warnings = Logger.make<unknown, void>(({ logLevel, message }) => {
  if (logLevel === "Warn") warned.push(String(message));
  if (logLevel === "Info") noted.push(String(message));
});

let inbox = new FakeInbox();
let server = new Server();

beforeEach(() => {
  inbox = new FakeInbox();
  server = new Server();
  inbox.now = start;
  warned.length = 0;
  noted.length = 0;
});

interface Watcher {
  readonly pass: Effect.Effect<void>;
  readonly reportWaiting: Effect.Effect<void>;
}

const Watch = Context.Service<Watcher, Watcher>("DoorTest/Watcher");

const open = () =>
  ManagedRuntime.make(
    Layer.mergeAll(doorLayer, Layer.effect(Watch, makeWatcher)).pipe(
      Layer.provideMerge(server.layer),
      Layer.provideMerge(inbox.layer),
      Layer.provideMerge(
        Layer.succeed(Identity, Identity.of({ machine, version: "0" })),
      ),
      Layer.provideMerge(layerOf({})),
      Layer.provideMerge(Logger.layer([warnings])),
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
      Layer.provideMerge(BunServices.layer),
    ),
  );

const sendNew = (key: string) =>
  Effect.flatMap(Door, (door) =>
    door.send(
      decodeSend({
        key: `ibx_${key}`,
        send: { subject: "S", body: "asking" },
      }),
    ),
  );

test("a send into a thread whose answer was lost is repeated under the same message", async () => {
  const runtime = open();
  const first = await runtime.runPromise(sendNew("a"));
  const thread = String(first.thread);

  // The thread's newest message moves on before the retry.
  inbox.dropReplies = 1;

  const into = Effect.flatMap(Door, (door) =>
    door.send(decodeSend({ key: "b", send: { thread, body: "more" } })),
  );

  expect((await runtime.runPromiseExit(into))._tag).toBe("Failure");

  inbox.person(thread, "hello");

  const again = await runtime.runPromise(into);

  expect(inbox.threads.get(thread)?.filter((m) => m.key === "b")).toHaveLength(
    1,
  );
  expect(String(again.thread)).toBe(thread);

  await runtime.dispose();
});

test("a Daily summary's thread a month quiet is looked at every ten minutes, and a late reply still gets through", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("summary"));
  const thread = String(sent.thread);

  server.threads.add(thread);
  server.subjects.set(thread, "Daily summary: Tuesday 10 March 2026");

  let reads = 0;
  const call = inbox.call.bind(inbox);

  inbox.call = (action, input, session, peek) => {
    if (action === "read_thread" && input.thread_id === thread) reads++;

    return call(action, input, session, peek);
  };

  const passAt = async (at: number) => {
    inbox.now = at;

    await runtime.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(at);
        yield* (yield* Watch).pass;
      }),
    );
  };

  const month = start + 31 * 24 * 60 * 60 * 1000;

  await passAt(month);
  await passAt(month + 30_000);

  expect(reads).toBe(1);

  inbox.person(thread, "Undo that");
  await passAt(month + 11 * 60_000);

  expect(server.ingested.map(({ reply }) => reply.text)).toEqual(["Undo that"]);

  await runtime.dispose();
});

test("a send's page is written here and attached, asking for no verdict", async () => {
  const runtime = open();

  const state = await runtime.runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.makeTempDirectory({ prefix: "door-page-" }),
    ),
  );

  const posted: Array<object> = [];
  const call = inbox.call.bind(inbox);

  inbox.call = (action, input, session, peek) => {
    if (action === "send_message") posted.push(input);

    return call(action, input, session, peek);
  };

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.send(
        decodeSend({
          key: "ibx_page",
          send: {
            subject: "Daily summary",
            body: "[The code](day.html)",
            page: { name: "day.html", title: "Day", markdown: "The changes" },
          },
        }),
      ),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ XDG_STATE_HOME: state }),
      ),
    ),
  );

  const file = `${state}/upkeep/reports/day.html`;

  expect(posted[0]).toMatchObject({ attachments: [file] });
  expect(posted[0]).not.toHaveProperty("approval");

  expect(
    await runtime.runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)),
    ),
  ).toContain("The changes");

  await runtime.runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.remove(state, { recursive: true }),
    ),
  );

  await runtime.dispose();
});

test("a new thread for a coordinator is filed under its session's folder, and nothing else is", async () => {
  server.sessions = [
    sessionOf("ses_coord", {
      role: "coordinator",
      state: "running",
      directory: "/cache/upkeep/scratch/abc",
    }),
  ];
  server.current.set("general", "ses_coord");

  const runtime = open();

  const send = (key: string, send: Record<string, string>) =>
    Effect.flatMap(Door, (door) =>
      door.send(decodeSend({ key, send: { body: "asking", ...send } })),
    );

  const filed = await runtime.runPromise(
    send("a", { subject: "Permissions: general", coordinator: "general" }),
  );

  const unknown = await runtime.runPromise(
    send("b", { subject: "Permissions: other", coordinator: "other" }),
  );

  const linked = await runtime.runPromise(
    send("c", {
      subject: "About a session",
      coordinator: "general",
      session: "ses_coord",
    }),
  );

  const reply = await runtime.runPromise(
    send("d", { thread: String(filed.thread), coordinator: "general" }),
  );

  expect(inbox.filed.get(String(filed.thread))).toBe(
    "/cache/upkeep/scratch/abc",
  );
  expect(inbox.filed.has(String(unknown.thread))).toBe(false);
  expect(inbox.filed.has(String(linked.thread))).toBe(false);
  expect(inbox.filed.size).toBe(1);
  expect(String(reply.thread)).toBe(String(filed.thread));

  await runtime.dispose();
});

test("a withdraw of a message with no open question still succeeds, however long the refusal", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));

  const withdraw = Effect.flatMap(Door, (door) =>
    door.withdraw(
      decodeWithdraw({
        thread: sent.thread,
        message: sent.message,
        reason: "Not needed",
      }),
    ),
  );

  await runtime.runPromise(withdraw);
  await runtime.runPromise(withdraw);

  const posted = inbox.threads
    .get(String(sent.thread))
    ?.filter((message) => message.key?.startsWith("withdraw:"));

  expect(posted).toHaveLength(1);
  expect(posted?.[0]?.key).toBe(`withdraw:${sent.message}:plain`);

  await runtime.dispose();
});

test("a withdraw supersedes the open questions of the message", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  inbox.ask(thread, "q1");

  const withdraw = Effect.flatMap(Door, (door) =>
    door.withdraw(
      decodeWithdraw({
        thread: sent.thread,
        message: sent.message,
        reason: "Not needed",
      }),
    ),
  );

  await runtime.runPromise(withdraw);
  await runtime.runPromise(withdraw);

  expect(inbox.threads.get(thread)?.[0]?.questions.map((q) => q.state)).toEqual(
    ["replaced"],
  );
  // The second finds the line written and posts nothing
  expect(
    inbox.posts.filter((post) => post.key === `withdraw:${sent.message}`),
  ).toHaveLength(1);

  await runtime.dispose();
});

test("a withdraw that says it closes the thread's last card archives the thread after the closing line, and one that doesn't leaves it open", async () => {
  const runtime = open();
  const last = await runtime.runPromise(sendNew("a"));
  const other = await runtime.runPromise(sendNew("b"));

  const withdraw = (sent: typeof last, archive?: boolean) =>
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: sent.thread,
          message: sent.message,
          reason: "Answered in dashboard: Deny",
          ...(archive !== undefined && { archive }),
        }),
      ),
    );

  await runtime.runPromise(withdraw(other));

  expect([...inbox.archived]).toEqual([]);

  await runtime.runPromise(withdraw(last, true));

  expect([...inbox.archived]).toEqual([String(last.thread)]);
  // Read with it; the thread of other work keeps what's unread in it
  expect([...inbox.unread]).toEqual([String(other.thread)]);
  expect(inbox.resolves).toEqual([]);

  // The closing line is written before the thread is archived
  expect(
    inbox.threads
      .get(String(last.thread))
      ?.some((message) => message.key?.startsWith("withdraw:")),
  ).toBe(true);

  await runtime.dispose();
});

const closingLines = (thread: string) =>
  inbox.threads
    .get(thread)
    ?.filter((message) => message.key?.startsWith("withdraw:")).length;

const closeLast = (sent: {
  readonly thread: unknown;
  readonly message: unknown;
}) =>
  Effect.flatMap(Door, (door) =>
    door.withdraw(
      decodeWithdraw({
        thread: sent.thread,
        message: sent.message,
        reason: "Answered in dashboard: Deny",
        archive: true,
      }),
    ),
  );

test("an open, a picked and an answered last card all end with the thread archived and read", async () => {
  const runtime = open();
  const still = await runtime.runPromise(sendNew("open"));
  const picked = await runtime.runPromise(sendNew("picked"));
  const answered = await runtime.runPromise(sendNew("answered"));

  inbox.ask(String(still.thread), "q1");
  inbox.ask(String(picked.thread), "q1");
  inbox.ask(String(answered.thread), "q1");
  inbox.person(
    String(picked.thread),
    "Thinking",
    {},
    { drafts: { q1: "Deny" } },
  );
  inbox.person(String(answered.thread), "", { q1: "Deny" });

  for (const sent of [still, picked, answered]) {
    await runtime.runPromise(closeLast(sent));
    expect(closingLines(String(sent.thread))).toBe(1);
  }

  const threads = [still, picked, answered].map((each) => String(each.thread));

  expect([...inbox.archived].sort()).toEqual(threads.sort());
  expect([...inbox.unread]).toEqual([]);

  await runtime.dispose();
});

test("an archive that fails, or doesn't answer archived, is InboxUnreachable and tried again with one closing line", async () => {
  const runtime = open();

  for (const picked of [false, true]) {
    const sent = await runtime.runPromise(sendNew(`a${picked}`));
    const thread = String(sent.thread);

    inbox.ask(thread, "q1");

    if (picked)
      inbox.person(thread, "Thinking", {}, { drafts: { q1: "Deny" } });

    for (const fault of ["refused", "listed"] as const) {
      inbox.archiveFaults.push(fault);

      const exit = await runtime.runPromiseExit(closeLast(sent));

      expect(JSON.stringify(exit)).toContain("InboxUnreachable");
      expect(inbox.archived.has(thread)).toBe(false);
    }

    await runtime.runPromise(closeLast(sent));

    expect(closingLines(thread)).toBe(1);
    expect(inbox.archived.has(thread)).toBe(true);
    expect(inbox.unread.has(thread)).toBe(false);
  }

  await runtime.dispose();
});

test("a thread archived before, with another card since, is archived again when its last card closes and not before", async () => {
  const runtime = open();
  const first = await runtime.runPromise(sendNew("a"));
  const thread = String(first.thread);

  inbox.ask(thread, "q1");
  await runtime.runPromise(closeLast(first));

  const joined = async (body: string, key: string) => {
    inbox.now += 1_000;
    inbox.call("send_message", { body, reply_to: thread });
    inbox.ask(thread, key);

    return {
      thread: first.thread,
      message: inbox.threads.get(thread)?.at(-1)?.id,
    };
  };

  const second = await joined("Another card", "q2");
  const third = await joined("And another", "q3");

  inbox.now += 1_000;
  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: second.thread,
          message: second.message,
          reason: "No longer needed",
        }),
      ),
    ),
  );

  expect(inbox.archived.has(thread)).toBe(false);
  expect(inbox.unread.has(thread)).toBe(true);

  await runtime.runPromise(closeLast(third));

  expect(inbox.archived.has(thread)).toBe(true);
  expect(inbox.unread.has(thread)).toBe(false);

  await runtime.dispose();
});

test("a thread he archived by hand stays archived: a withdraw writes no line in it and archives nothing", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  inbox.ask(thread, "q1");
  inbox.now += 1_000;
  inbox.threadCommand("archive", thread);

  for (const archive of [true, false])
    await runtime.runPromise(
      Effect.flatMap(Door, (door) =>
        door.withdraw(
          decodeWithdraw({
            thread: sent.thread,
            message: sent.message,
            reason: "Answered in dashboard: Deny",
            archive,
          }),
        ),
      ),
    );

  expect(closingLines(thread)).toBe(0);
  expect(inbox.commands.filter((each) => each.includes("threads"))).toEqual([]);
  expect([...inbox.archived]).toEqual([thread]);

  await runtime.dispose();
});

test("a thread he archives between the read and the closing line is archived again, as the line brings it back", async () => {
  const runtime = open();

  for (const threadCommands of [true, false]) {
    inbox.threadCommands = threadCommands;

    for (const archive of [true, false]) {
      const sent = await runtime.runPromise(
        sendNew(`a${threadCommands}${archive}`),
      );

      const thread = String(sent.thread);

      inbox.now += 1_000;
      inbox.beforeClosing.push(() => {
        if (threadCommands) inbox.threadCommand("archive", thread);
        else
          inbox.call("resolve_message", {
            message_id: thread,
            resolved: true,
          });
      });

      await runtime.runPromise(
        Effect.flatMap(Door, (door) =>
          door.withdraw(
            decodeWithdraw({
              thread: sent.thread,
              message: sent.message,
              reason: "Answered in dashboard: Deny",
              archive,
            }),
          ),
        ),
      );

      expect(closingLines(thread)).toBe(1);
      expect(inbox.archived.has(thread)).toBe(true);

      if (!threadCommands)
        expect(
          inbox.resolves
            .filter((each) => each.thread === thread)
            .map((each) => each.resolved),
        ).toEqual([true, false, true]);
    }
  }

  await runtime.dispose();
});

/** A thread of other work, a report in it he has looked at or not, and a permission's card with its question open. */
const otherWork = async (
  runtime: ReturnType<typeof open>,
  key: string,
  seen = true,
) => {
  const report = await runtime.runPromise(sendNew(key));
  const thread = String(report.thread);

  if (seen) inbox.look(thread);

  const card = await runtime.runPromise(sendCard(`${key}c`, report.thread));

  inbox.ask(thread, `q${key}`);

  return { thread, card };
};

const sendCard = (key: string, thread: InboxSent["thread"]) =>
  Effect.flatMap(Door, (door) =>
    door.send(
      decodeSend({
        key: `ibx_${key}`,
        send: { thread, body: `Allow ${key}?` },
      }),
    ),
  );

const closeOver = (
  card: { readonly thread: unknown; readonly message: unknown },
  cards: ReadonlyArray<unknown> = [card.message],
) =>
  Effect.flatMap(Door, (door) =>
    door.withdraw(
      decodeWithdraw({
        thread: card.thread,
        message: card.message,
        reason: "No longer needed",
        read: cards,
      }),
    ),
  );

test("a thread of other work is marked read when its last card closes, and stays, unless something else in it is new to him", async () => {
  const runtime = open();

  // All that's new is the card and the line that closes it
  const plain = await otherWork(runtime, "plain");

  await runtime.runPromise(closeOver(plain.card));

  expect(inbox.unread.has(plain.thread)).toBe(false);

  // Another card there, closed while the first was open
  const two = await otherWork(runtime, "two");
  const second = await runtime.runPromise(sendCard("second", two.card.thread));

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: two.card.thread,
          message: two.card.message,
          reason: "Answered in OpenCode",
        }),
      ),
    ),
  );

  expect(inbox.unread.has(two.thread)).toBe(true);

  await runtime.runPromise(
    closeOver(second, [two.card.message, second.message]),
  );

  expect(inbox.unread.has(two.thread)).toBe(false);

  const before = await otherWork(runtime, "before", false);
  const since = await otherWork(runtime, "since");
  const asking = await otherWork(runtime, "asking");

  inbox.scriptIn(since.thread, "The wider rule is in");
  inbox.ask(asking.thread, "other");

  // A question on the report rather than the card
  inbox.threads
    .get(asking.thread)?.[0]
    ?.questions.push(
      ...(inbox.threads.get(asking.thread)?.at(-1)?.questions.splice(1) ?? []),
    );

  for (const each of [before, since, asking]) {
    await runtime.runPromise(closeOver(each.card));

    expect(inbox.unread.has(each.thread)).toBe(true);
  }

  expect([...inbox.archived]).toEqual([]);
  expect(inbox.resolves).toEqual([]);

  await runtime.dispose();
});

test("a thread of other work is left unread when the door can't tell what's new, and when the Inbox can't only mark it read", async () => {
  const runtime = open();

  for (const routes of ["missing", "malformed", "wrong shape"] as const) {
    const each = await otherWork(runtime, routes.replace(" ", "-"));

    inbox.routes = routes;
    await runtime.runPromise(closeOver(each.card));
    inbox.routes = "answer";

    expect(inbox.unread.has(each.thread)).toBe(true);
  }

  const older = await otherWork(runtime, "older");

  inbox.threadCommands = false;
  await runtime.runPromise(closeOver(older.card));

  expect(inbox.unread.has(older.thread)).toBe(true);
  expect(inbox.resolves).toEqual([]);

  await runtime.dispose();
});

test("marking a thread of other work read is tried again with one closing line, and a message written meanwhile stays new", async () => {
  const runtime = open();
  const failed = await otherWork(runtime, "failed");

  inbox.readFaults = 1;

  const exit = await runtime.runPromiseExit(closeOver(failed.card));

  expect(JSON.stringify(exit)).toContain("InboxUnreachable");
  expect(inbox.unread.has(failed.thread)).toBe(true);

  await runtime.runPromise(closeOver(failed.card));

  expect(closingLines(failed.thread)).toBe(1);
  expect(inbox.unread.has(failed.thread)).toBe(false);

  const meanwhile = await otherWork(runtime, "meanwhile");

  inbox.afterShown.push(() =>
    inbox.scriptIn(meanwhile.thread, "The wider rule is in"),
  );
  await runtime.runPromise(closeOver(meanwhile.card));

  expect(inbox.unread.has(meanwhile.thread)).toBe(true);

  await runtime.dispose();
});

test("a thread is left as it is when something landed after the closing line or another question waits, and another agent's words aren't taken as the closing line", async () => {
  const runtime = open();

  const withdraw = (
    sent: InboxSent,
    extra: { archive?: boolean; read?: Array<unknown> } = {},
  ) =>
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: sent.thread,
          message: sent.message,
          reason: "No longer needed",
          ...extra,
        }),
      ),
    );

  // He archived it just before the line, and a message landed before the try
  // that would have put it away again
  const late = await otherWork(runtime, "late");

  inbox.beforeClosing.push(() => inbox.archiveByHand(late.thread));
  inbox.archiveFaults.push("refused");
  await runtime.runPromiseExit(withdraw(late.card));
  inbox.scriptIn(late.thread, "One more thing");
  await runtime.runPromise(withdraw(late.card, { read: [late.card.message] }));

  expect(inbox.archived.has(late.thread)).toBe(false);
  expect(inbox.unread.has(late.thread)).toBe(true);

  // Another agent asked something in the permission's own thread
  const own = await runtime.runPromise(sendNew("own"));
  const thread = String(own.thread);

  inbox.ask(thread, "card");
  inbox.scriptIn(thread, "And which branch?");
  inbox.ask(thread, "branch");
  await runtime.runPromise(withdraw(own, { archive: true }));

  expect(inbox.archived.has(thread)).toBe(false);
  expect(inbox.unread.has(thread)).toBe(true);
  expect(
    inbox.threads
      .get(thread)
      ?.flatMap((message) => message.questions)
      .map((question) => [question.key, question.state]),
  ).toEqual([
    ["card", "replaced"],
    ["branch", "open"],
  ]);

  // Another agent answered the card with the words the line would have
  const echoed = await otherWork(runtime, "echoed");

  inbox.postIn(echoed.thread, "ses_other", "No longer needed");
  await runtime.runPromise(withdraw(echoed.card));

  expect(closingLines(echoed.thread)).toBe(1);
  expect(inbox.asking(echoed.thread)).toBe(false);

  await runtime.dispose();
});

test("an Inbox without the threads commands is archived with resolve_message", async () => {
  const runtime = open();

  inbox.threadCommands = false;

  const sent = await runtime.runPromise(sendNew("a"));

  await runtime.runPromise(closeLast(sent));

  expect([...inbox.archived]).toEqual([String(sent.thread)]);
  expect(inbox.resolves).toEqual([
    { thread: String(sent.thread), resolved: true },
  ]);

  await runtime.dispose();
});

test("archiving a thread the Inbox no longer has is success, and an Inbox that is down is InboxUnreachable", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));

  const withdraw = Effect.flatMap(Door, (door) =>
    door.withdraw(
      decodeWithdraw({
        thread: sent.thread,
        message: sent.message,
        reason: "Not needed",
        archive: true,
      }),
    ),
  );

  inbox.threads.delete(String(sent.thread));

  expect((await runtime.runPromiseExit(withdraw))._tag).toBe("Success");

  inbox.up = false;

  const exit = await runtime.runPromiseExit(withdraw);

  expect(JSON.stringify(exit)).toContain("InboxUnreachable");

  await runtime.dispose();
});

const passes = async (runtime: ReturnType<typeof open>) => {
  await runtime.runPromise(
    Effect.flatMap(Watch, (watch) => watch.pass).pipe(
      Effect.andThen(TestClock.adjust("30 seconds")),
    ),
  );
};

const answersOf = (message: string) =>
  server.ingested.find((each) => String(each.reply.message) === message)?.reply
    .answers;

test("a draft he hasn't sent is never an answer", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  server.threads.add(thread);
  inbox.ask(thread, "q1");

  const reply = inbox.person(
    thread,
    "thinking",
    {},
    { drafts: { q1: "maybe" } },
  );

  await passes(runtime);

  expect(answersOf(reply?.id ?? "")).toEqual({});

  await runtime.dispose();
});

test("an answer to a question on an earlier message rides on his next reply, once", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  server.threads.add(thread);
  inbox.ask(thread, "q1");

  const second = await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.send(decodeSend({ key: "b", send: { thread, body: "and more" } })),
    ),
  );

  inbox.ask(thread, "q2");

  // One send answers both messages' questions, as a reply to the newest.
  const answered = inbox.person(
    thread,
    "done",
    { q1: "yes", q2: "no" },
    { replyTo: String(second.message) },
  );

  const followUp = inbox.person(thread, "one more thing");

  await passes(runtime);

  expect(answersOf(answered?.id ?? "")).toEqual({
    [`${sent.message}/q1`]: "yes",
    [`${second.message}/q2`]: "no",
  });
  expect(answersOf(followUp?.id ?? "")).toEqual({});

  const another = inbox.person(thread, "and again");

  await passes(runtime);

  expect(answersOf(another?.id ?? "")).toEqual({});

  await runtime.dispose();
});

const coordinator = () =>
  sessionOf("ses_coord", {
    role: "coordinator",
    state: "running",
    directory: "/repo/a",
  });

const builder = () =>
  sessionOf("ses_build", {
    role: "builder",
    state: "idle",
    directory: "/repo/b",
  });

const heard = () =>
  server.ingested.map((each) => [
    String(each.reply.message),
    each.reply.session === undefined ? null : String(each.reply.session),
    each.routed._tag,
  ]);

const heardFrom = () => heard().map(([, session]) => session);

test("his reply in a thread a session posted in with the Inbox's own tool reaches the server once with that session, and again after a restart only as a duplicate", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const reply = inbox.person(thread, "yes")?.id ?? "";

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([[reply, "ses_coord", "Coordinator"]]);

  await runtime.dispose();

  const restarted = open();
  const next = inbox.person(thread, "and one more")?.id ?? "";

  await passes(restarted);
  await passes(restarted);

  expect(heard()).toEqual([
    [reply, "ses_coord", "Coordinator"],
    [reply, "ses_coord", "Duplicate"],
    [next, "ses_coord", "Coordinator"],
  ]);

  await restarted.dispose();
});

test("a reply he wrote before the agent's last message was answered, so only those after it are passed on", async () => {
  server.sessions = [builder()];

  const runtime = open();
  const thread = inbox.postAs("ses_build", "/repo/b", "Asking");

  inbox.person(thread, "old");
  inbox.call("send_message", { body: "Got it", reply_to: thread }, "ses_build");

  const fresh = inbox.person(thread, "new")?.id ?? "";

  await passes(runtime);

  expect(heard()).toEqual([[fresh, "ses_build", "Coordinator"]]);

  await runtime.dispose();
});

test("a thread the server made a row for is read as the session's, not again as one of Upkeep's own", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "yes");

  await passes(runtime);

  expect(server.adopted.has(thread)).toBe(true);

  const later = inbox.person(thread, "also")?.id ?? "";

  await passes(runtime);

  expect(heardFrom()).toEqual(["ses_coord", "ses_coord"]);
  expect(heard()[1]?.[0]).toBe(later);

  await runtime.dispose();
});

test("a live coordinator is also looked for in every folder of the Inbox, every ten minutes, and a worker only in its own", async () => {
  server.sessions = [coordinator(), builder()];

  const runtime = open();
  const first = inbox.postAs("ses_coord", "/repo/other", "First");

  inbox.person(first, "one");
  inbox.person(inbox.postAs("ses_build", "/repo/other", "Not mine"), "two");

  await passes(runtime);

  expect(heardFrom()).toEqual(["ses_coord"]);

  inbox.person(inbox.postAs("ses_coord", "/repo/other", "Second"), "three");

  for (const _ of Array.from({ length: 19 })) await passes(runtime);

  expect(heard()).toHaveLength(1);

  await passes(runtime);

  // The worker's, which no listing of its own gives, is found as a late answer
  expect(heardFrom()).toEqual(["ses_coord", "ses_coord", "ses_build"]);

  await runtime.dispose();
});

test("the folders a coordinator is looked for in are spread over the passes of the ten minutes, each listed once", async () => {
  server.sessions = [coordinator()];

  const folders = Array.from({ length: 38 }, (_, n) => `/repo/f${n}`);

  for (const folder of folders) inbox.postAs("ses_other", folder, "Elsewhere");

  const runtime = open();

  const listed = () =>
    inbox.listings.filter(
      (one) => one.session === "ses_coord" && one.root !== "/repo/a",
    );

  await passes(runtime);

  expect(listed()).toHaveLength(2);

  for (const _ of Array.from({ length: 18 })) await passes(runtime);

  expect(listed()).toHaveLength(38);
  expect(new Set(listed().map((one) => one.root)).size).toBe(38);

  for (const _ of Array.from({ length: 20 })) await passes(runtime);

  expect(listed()).toHaveLength(76);

  await runtime.dispose();
});

test("a folder the Inbox says isn't here is left alone for ten minutes, for a coordinator and for an ended session", async () => {
  server.sessions = [
    coordinator(),
    sessionOf("ses_gone", {
      role: "builder",
      state: "ended",
      directory: "/repo/gone",
      endedAt: start - 3_600_000,
    }),
  ];

  inbox.postAs("ses_other", "/repo/ghost", "Elsewhere");
  inbox.absent.add("/repo/ghost");
  inbox.absent.add("/repo/gone");

  const runtime = open();

  const tried = (root: string) =>
    inbox.listings.filter((one) => one.root === root && one.session !== "")
      .length;

  for (const _ of Array.from({ length: 20 })) await passes(runtime);

  expect([tried("/repo/ghost"), tried("/repo/gone")]).toEqual([1, 1]);

  await passes(runtime);

  expect([tried("/repo/ghost"), tried("/repo/gone")]).toEqual([2, 2]);

  await runtime.dispose();
});

test("a session that ended in the last day is still watched, and one that ended before that isn't", async () => {
  server.sessions = [
    sessionOf("ses_recent", {
      role: "coordinator",
      state: "ended",
      directory: "/repo/a",
      endedAt: start - 3_600_000,
    }),
    sessionOf("ses_old", {
      role: "coordinator",
      state: "ended",
      directory: "/repo/b",
      endedAt: start - 3 * 86_400_000,
    }),
  ];

  const runtime = open();
  const recent = inbox.person(inbox.postAs("ses_recent", "/repo/a", "A"), "x");
  inbox.person(inbox.postAs("ses_old", "/repo/b", "B"), "y");

  await passes(runtime);

  expect(heard()).toEqual([[recent?.id ?? "", "ses_recent", "Coordinator"]]);

  await runtime.dispose();
});

test("a session that ended is listed every two minutes and a live one every pass, and a reply to the ended one still arrives once", async () => {
  server.sessions = [
    builder(),
    sessionOf("ses_recent", {
      role: "coordinator",
      state: "ended",
      directory: "/repo/a",
      endedAt: start - 3_600_000,
    }),
  ];

  const listed = (session: string) =>
    inbox.listings.filter((one) => one.session === session).length;

  const runtime = open();
  const thread = inbox.postAs("ses_recent", "/repo/a", "A");

  await passes(runtime);

  expect([listed("ses_build"), listed("ses_recent")]).toEqual([1, 1]);

  const reply = inbox.person(thread, "x")?.id ?? "";

  for (const _ of [1, 2, 3]) await passes(runtime);

  expect([listed("ses_build"), listed("ses_recent")]).toEqual([4, 1]);
  expect(heard()).toEqual([]);

  await passes(runtime);

  expect([listed("ses_build"), listed("ses_recent")]).toEqual([5, 2]);
  expect(heard()).toEqual([[reply, "ses_recent", "Coordinator"]]);

  for (const _ of [1, 2, 3, 4, 5]) await passes(runtime);

  expect(listed("ses_recent")).toBe(3);
  expect(heard()).toHaveLength(1);

  await runtime.dispose();
});

/** A Tidy's text as the Inbox writes it for `session`, about `threads`. */
const tidyFor = (session: string, ...threads: ReadonlyArray<string>) =>
  [
    "The person asked you, from the Plannotator Inbox, to tidy your threads there.",
    `How to do it. In that script, pass \`--session opencode:${session}\` to every \`plannotator inbox call\`, so it writes as you.`,
    ...threads.map(
      (thread, n) =>
        `${n + 1}. ${thread} · upkeep (reply_to msg_${thread})\n   - ${session} asked a question`,
    ),
  ].join("\n\n");

/** Three ended sessions of General, each with a Tidy waiting. */
const askedEnded = () => {
  server.sessions = ["ses_a", "ses_b", "ses_c"].map((id) =>
    sessionOf(id, {
      role: "coordinator",
      state: "ended",
      directory: "/repo/a",
      endedAt: start - 3_600_000,
    }),
  );
  server.current.set("general", "ses_now");

  for (const id of ["ses_a", "ses_b", "ses_c"])
    inbox.tidies.set(id, { id: `msg_${id}`, text: tidyFor(id, id) });
};

test("Tidies to ended sessions listed on different passes become one wake of the coordinator's current session", async () => {
  askedEnded();

  const runtime = open();

  for (const _ of [1, 2, 3, 4]) await passes(runtime);

  expect(inbox.tidies.size).toBe(0);
  expect(server.wakes).toEqual([]);

  server.current.set("general", "ses_new");
  await passes(runtime);

  expect(server.wakes.map((wake) => wake.session)).toEqual(["ses_new"]);
  expect(server.wakes[0]?.message).toContain(
    "It went to 3 of your earlier sessions",
  );
  expect(server.wakes[0]?.message).toContain("3. ses_c · upkeep");

  for (const _ of [1, 2, 3, 4, 5, 6]) await passes(runtime);

  expect(server.wakes).toHaveLength(1);

  await runtime.dispose();
});

test("a Tidy whose wake failed is passed on again, then only once", async () => {
  askedEnded();
  server.failWake = 1;

  const runtime = open();

  for (const _ of [1, 2, 3, 4, 5]) await passes(runtime);

  expect(server.wakes).toEqual([]);

  for (const _ of [1, 2, 3]) await passes(runtime);

  expect(server.wakes.map((wake) => wake.session)).toEqual(["ses_now"]);

  await runtime.dispose();
});

test("a Tidy's copy in a thread with a card is never ingested, and a reply after it is", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_other", "/repo/a", "Theirs");

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.send(
        decodeSend({
          key: "ibx_card",
          thread,
          send: { subject: "S", body: "a card" },
        }),
      ),
    ),
  );
  server.threads.add(thread);
  inbox.tidyCopy(thread, "Tidy these threads");

  for (let n = 0; n < 24; n++) await passes(runtime);

  expect(heard()).toEqual([]);

  const reply = inbox.person(thread, "yes", {}, { replyTo: thread });

  for (let n = 0; n < 24; n++) await passes(runtime);

  expect(heard().map(([id]) => id)).toEqual([reply?.id ?? ""]);

  await runtime.dispose();
});

test("Tidy texts merge by thread, with no --session left, and one without items is kept whole", () => {
  const combined =
    "Gather these questions. In that script, pass `--session opencode:ses_c` to every `plannotator inbox call`, so it writes as you.\n\nThen say so.";

  const typed = ["The person", "An agent"].map(
    (who) => `${who} added, for this Tidy: "Keep CI open".`,
  );

  const merged = mergeTidies(
    [
      [tidyFor("ses_a", "one", "two"), ...typed].join("\n\n"),
      tidyFor("ses_b", "one"),
      combined,
    ],
    3,
  );

  for (const words of typed) expect(merged).toContain(words);

  expect(merged).toContain(
    "1. one · upkeep (reply_to msg_one)\n   - ses_a asked a question\n   - ses_b asked a question",
  );
  expect(merged).toContain("2. two · upkeep (reply_to msg_two)");
  expect(merged).not.toContain("3. ");
  expect(merged).not.toContain("--session opencode");
  expect(merged).toContain("Gather these questions.\n\nThen say so.");
});

/** A coordinator's session that ended `days` days before the test began. */
const endedDaysAgo = (id: string, days: number) =>
  sessionOf(id, {
    role: "coordinator",
    state: "ended",
    directory: "/repo/a",
    endedAt: start - days * 86_400_000,
  });

/** Enough passes for every folder to have been listed for anyone, twice. */
const lateRounds = async (runtime: ReturnType<typeof open>) => {
  for (let n = 0; n < 62; n++) await passes(runtime);
};

test("an answer to a session that ended over a day ago is passed on once", async () => {
  server.sessions = [endedDaysAgo("ses_old", 3)];

  const runtime = open();
  const thread = inbox.postAs("ses_old", "/repo/a", "Asking");
  inbox.postAs("ses_stranger", "/repo/a", "Theirs");

  const reply = inbox.person(thread, "yes")?.id ?? "";
  inbox.person(inbox.postAs("ses_stranger", "/repo/a", "Other"), "no");

  for (let n = 0; n < 20; n++) await passes(runtime);

  expect(heard()).toEqual([]);

  await lateRounds(runtime);

  expect(heard()).toEqual([[reply, "ses_old", "Coordinator"]]);

  await runtime.dispose();
});

test("an answer in a thread under another folder than its ended session's is passed on", async () => {
  server.sessions = [endedDaysAgo("ses_recent", 0.1)];

  const runtime = open();

  const reply =
    inbox.person(inbox.postAs("ses_recent", "/repo/other", "Elsewhere"), "yes")
      ?.id ?? "";

  await lateRounds(runtime);

  expect(heard()).toEqual([[reply, "ses_recent", "Coordinator"]]);

  await runtime.dispose();
});

test("his verdicts on reviews a script sent into a coordinator's thread all reach that coordinator, once", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  const reviews = ["one", "two", "three"].map((name) =>
    inbox.scriptIn(thread, name),
  );

  await passes(runtime);

  const verdicts: Array<string> = [];

  for (const review of reviews) {
    verdicts.push(
      inbox.review(thread, review.id, "approved", "Approved")?.id ?? "",
    );

    if (review !== reviews[1]) await passes(runtime);
  }

  for (let n = 0; n < 10; n++) await passes(runtime);

  expect(heard()).toEqual(
    verdicts.map((id) => [id, "ses_coord", "Coordinator"]),
  );

  await runtime.dispose();
});

test("a reply under another session's message in a shared thread is left to the Inbox's wake for three minutes, then passed on", async () => {
  server.sessions = [coordinator(), builder()];
  inbox.live.add("ses_build");

  const runtime = open();

  const replies = [true, false].map((delivered) => {
    const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
    const asked = inbox.postIn(thread, "ses_build", "Mine");

    const reply = inbox.person(thread, "yes", {}, { replyTo: asked.id });

    if (delivered && reply !== undefined)
      reply.delivery = { state: "delivered", session: "ses_build" };

    return reply?.id ?? "";
  });

  for (let n = 0; n < 6; n++) await passes(runtime);

  expect(heard()).toEqual([]);

  for (let n = 0; n < 4; n++) await passes(runtime);

  expect(heard()).toEqual([[replies[1] ?? "", "ses_coord", "Coordinator"]]);
  expect(String(server.ingested[0]?.reply.asker)).toBe("ses_build");

  await runtime.dispose();
});

test("an answer to a script reaches the session whose thread it wrote in, however long ago that ended, and with no session in the thread it goes on with none", async () => {
  server.sessions = [endedDaysAgo("ses_old", 3)];

  const runtime = open();
  const owned = inbox.postAs("ses_old", "/repo/a", "Asking");

  inbox.scriptIn(owned, "From a script");

  const first = inbox.person(owned, "yes")?.id ?? "";
  const nobodys = inbox.postAs("", "/repo/a", "A script's own");
  const second = inbox.person(nobodys, "no")?.id ?? "";

  // Somebody else's agent, which Upkeep leaves alone
  inbox.person(inbox.postAs("ses_stranger", "/repo/a", "Theirs"), "no");

  // In a script's thread, one the Inbox put into a session is that session's
  const taken = inbox.person(inbox.postAs("", "/repo/a", "Taken"), "go");

  if (taken !== undefined)
    taken.delivery = { state: "delivered", session: "ses_stranger" };

  // His own thread, which no agent has written in yet
  const started = inbox.postAs("", "/repo/a", "Do this");

  inbox.threads.set(
    started,
    (inbox.threads.get(started) ?? []).map((each) => ({
      ...each,
      author: "person",
    })),
  );

  await lateRounds(runtime);

  expect(heard()).toHaveLength(2);
  expect(heard()).toContainEqual([first, "ses_old", "Coordinator"]);
  expect(heard()).toContainEqual([second, null, "Coordinator"]);

  await runtime.dispose();
});

test("a reply left to the Inbox's wake isn't taken as answered once an agent writes and he replies again", async () => {
  server.sessions = [coordinator(), builder()];
  inbox.live.add("ses_build");

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const asked = inbox.postIn(thread, "ses_build", "Mine");
  const first = inbox.person(thread, "yes", {}, { replyTo: asked.id });

  await passes(runtime);

  inbox.scriptIn(thread, "Noted");

  const second = inbox.person(thread, "and this", {}, { replyTo: thread });

  for (let n = 0; n < 10; n++) await passes(runtime);

  expect(heard()).toHaveLength(2);
  expect(heard()).toContainEqual([first?.id ?? "", "ses_coord", "Coordinator"]);
  expect(heard()).toContainEqual([
    second?.id ?? "",
    "ses_coord",
    "Coordinator",
  ]);

  await runtime.dispose();
});

test("a reply still waiting, or new since the last look, is passed on though the session answered a later one", async () => {
  server.sessions = [coordinator(), builder()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const asked = inbox.postIn(thread, "ses_build", "Mine");

  const waiting =
    inbox.person(thread, "yes", {}, { replyTo: asked.id })?.id ?? "";

  await passes(runtime);

  inbox.scriptIn(thread, "Noted");

  const later = inbox.person(thread, "and this")?.id ?? "";

  await passes(runtime);

  inbox.postIn(thread, "ses_coord", "Done");

  for (let n = 0; n < 10; n++) await passes(runtime);

  expect(heardFrom()).toEqual(["ses_coord", "ses_coord"]);
  expect(heard().map(([message]) => message)).toEqual([later, waiting]);

  const unlooked =
    inbox.person(thread, "one", {}, { replyTo: thread })?.id ?? "";

  inbox.person(thread, "two", {}, { replyTo: thread });
  inbox.postIn(thread, "ses_coord", "Done with that");

  for (let n = 0; n < 10; n++) await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([
    later,
    waiting,
    unlooked,
  ]);

  await runtime.dispose();
});

test("a reply already waiting is held for its three minutes though a later one makes the thread unread", async () => {
  server.sessions = [coordinator(), builder()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const asked = inbox.postIn(thread, "ses_build", "Mine");

  const waiting =
    inbox.person(thread, "yes", {}, { replyTo: asked.id })?.id ?? "";

  await passes(runtime);

  inbox.scriptIn(thread, "Noted");

  const later =
    inbox.person(thread, "and this", {}, { replyTo: thread })?.id ?? "";

  for (let n = 0; n < 4; n++) await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([later]);

  for (let n = 0; n < 6; n++) await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([later, waiting]);

  await runtime.dispose();
});

test("a reply one session's listing calls read and another's unread goes to the one that says unread, after the Inbox's wake has had its three minutes", async () => {
  server.sessions = [coordinator(), builder()];
  inbox.live.add("ses_build");

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  // From its own folder, so both sessions list the thread
  const asked = inbox.postIn(thread, "ses_build", "Mine", "/repo/b");
  const reply = inbox.person(thread, "yes", {}, { replyTo: asked.id });

  if (reply !== undefined) reply.to = "ses_build";

  for (let n = 0; n < 6; n++) await passes(runtime);

  expect(heard()).toEqual([]);

  for (let n = 0; n < 4; n++) await passes(runtime);

  expect(heard()).toEqual([[reply?.id ?? "", "ses_build", "Coordinator"]]);

  await runtime.dispose();
});

test("a coordinator's scratch folder is listed for anyone, and an agent run's isn't", async () => {
  const theirs = "/home/me/.cache/upkeep/scratch/abc";
  const runs = "/home/me/.cache/upkeep/scratch/def";

  server.sessions = [
    sessionOf("ses_old", {
      role: "coordinator",
      state: "ended",
      directory: theirs,
      endedAt: start - 3 * 86_400_000,
    }),
    sessionOf("ses_run", {
      role: "builder",
      state: "ended",
      directory: runs,
      endedAt: start - 3 * 86_400_000,
    }),
  ];

  const runtime = open();

  const reply =
    inbox.person(inbox.postAs("ses_old", theirs, "Asking"), "yes")?.id ?? "";

  inbox.person(inbox.postAs("ses_run", runs, "A run's"), "yes");

  await lateRounds(runtime);

  expect(heard()).toEqual([[reply, "ses_old", "Coordinator"]]);

  await runtime.dispose();
});

test("a late reply addressed to its ended session is passed on, though a listing for anyone calls it read", async () => {
  server.sessions = [endedDaysAgo("ses_old", 3)];

  const runtime = open();
  const thread = inbox.postAs("ses_old", "/repo/a", "Asking");
  const reply = inbox.person(thread, "yes");

  if (reply !== undefined) reply.to = "ses_old";

  inbox.readBySession.add(thread);

  await lateRounds(runtime);

  expect(heard()).toEqual([[reply?.id ?? "", "ses_old", "Coordinator"]]);

  await runtime.dispose();
});

test("an answer its session already read isn't passed on late", async () => {
  server.sessions = [endedDaysAgo("ses_old", 3)];

  const runtime = open();

  for (const to of [undefined, "ses_old"]) {
    const thread = inbox.postAs("ses_old", "/repo/a", "Asking");
    const reply = inbox.person(thread, "yes");

    if (reply !== undefined && to !== undefined) reply.to = to;

    inbox.readers.set(reply?.id ?? "", "ses_old");
    inbox.readBySession.add(thread);
  }

  await lateRounds(runtime);

  expect(heard()).toEqual([]);

  await runtime.dispose();
});

test("a pass over the Inbox's HTTP routes spawns no process, and still finds his replies in every folder", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const own = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const other = inbox.postAs("ses_coord", "/repo/other", "Elsewhere");

  const here = inbox.person(own, "yes")?.id ?? "";
  const there = inbox.person(other, "one")?.id ?? "";

  await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([here, there]);
  expect(inbox.commands).toEqual([]);

  await runtime.dispose();
});

for (const routes of ["missing", "malformed", "wrong shape"] as const)
  test(`a route of the Inbox that answers ${routes} is asked of the plannotator command instead, the warning is logged once across passes, and the pass still finds his replies`, async () => {
    server.sessions = [coordinator()];
    inbox.routes = routes;

    const runtime = open();
    const own = inbox.postAs("ses_coord", "/repo/a", "Asking");
    const other = inbox.postAs("ses_coord", "/repo/other", "Elsewhere");

    const here = inbox.person(own, "yes")?.id ?? "";
    const there = inbox.person(other, "one")?.id ?? "";

    await passes(runtime);

    expect(heard().map(([message]) => message)).toEqual([here, there]);
    expect(inbox.commands).toContain("inbox projects --json");
    expect(inbox.commands).toContain("inbox agents list --all --json");

    const asked = () =>
      inbox.commands.filter((one) => one === "inbox agents list --all --json")
        .length;

    expect(asked()).toBe(1);

    const again = inbox.person(own, "and again")?.id ?? "";

    await passes(runtime);

    expect(asked()).toBe(2);
    expect(heard().map(([message]) => message)).toEqual([here, there, again]);
    expect(
      warned.filter((line) => line.includes("route didn't answer")),
    ).toEqual([
      expect.stringContaining("inbox projects"),
      expect.stringContaining("inbox agents"),
    ]);

    await runtime.dispose();
  });

test("one row of the Inbox's list that doesn't fit doesn't lose the others, and it and a report that keeps failing are each told once", async () => {
  const listed = (id: string, project: { readonly name: string } | null) => ({
    thread_id: id,
    subject: id,
    section: "waiting",
    project,
    questions: { open: 2, picked: 0, stopped: false },
    last_at: "2026-12-30T12:00:00.000Z",
  });

  inbox.sections.push({
    threads: [
      listed("msg_good", { name: "upkeep" }),
      listed("msg_odd", null),
    ],
  });

  const runtime = open();

  const report = () =>
    runtime.runPromise(
      Effect.flatMap(Watch, (watch) => watch.reportWaiting),
    );

  const about = (words: string) =>
    warned.filter((line) => line.includes(words));

  await report();
  await report();

  expect(
    server.reports.map(({ threads }) =>
      threads.map(({ thread }) => String(thread)),
    ),
  ).toEqual([["msg_good"], ["msg_good"]]);
  expect(about("msg_odd")).toHaveLength(1);

  server.refusesReports = true;
  await report();
  await report();
  inbox.routes = "missing";
  await report();

  expect(about("isn't reaching Upkeep")).toEqual([
    expect.stringContaining("Unknown request tag: inbox.report"),
  ]);
  expect(noted.filter((line) => line.includes("again"))).toEqual([]);

  server.refusesReports = false;
  inbox.routes = "answer";
  await report();
  await report();

  expect(
    noted.filter((line) => line.includes("reaches Upkeep again")),
  ).toHaveLength(1);

  await runtime.dispose();
});

/** Real time for the watcher's own loops to get there, with the clock still unless `step` moves it. */
const until = (done: () => boolean, step: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    for (let tried = 0; tried < 400 && !done(); tried++) {
      yield* step;
      yield* Effect.promise(() => Bun.sleep(5));
    }
  });

test("a reply is passed on while the Inbox's list hangs, and the list is read again once it answers", async () => {
  server.sessions = [coordinator()];
  inbox.listHangs = true;

  const runtime = open();
  const own = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const here = inbox.person(own, "yes")?.id ?? "";

  const late = () =>
    warned.filter((line) => line.includes("isn't reaching Upkeep"));

  await runtime.runPromise(
    Effect.gen(function* () {
      yield* Layer.build(watcherLayer);

      // No time passes, so the list is still out when the reply arrives
      yield* until(() => heard().length > 0);

      expect(heard().map(([message]) => message)).toEqual([here]);
      expect(server.reports).toEqual([]);

      yield* until(() => late().length > 0, TestClock.adjust("1 second"));

      inbox.listHangs = false;

      yield* until(
        () => server.reports.length > 0,
        TestClock.adjust("1 second"),
      );
    }).pipe(Effect.scoped),
  );

  expect(late()).toHaveLength(1);
  expect(server.reports.length).toBeGreaterThan(0);

  await runtime.dispose();
});

const sendTried = (runtime: ReturnType<typeof open>, key: string) =>
  runtime.runPromiseExit(sendNew(key));

test("an Inbox that isn't running is started once per worker run and the call tried again, and the port is read from its registry on every call", async () => {
  const runtime = open();

  inbox.up = false;
  inbox.startable = true;
  inbox.register(false);

  expect((await sendTried(runtime, "a"))._tag).toBe("Success");
  expect(inbox.started).toBe(1);

  // It restarts on another port
  inbox.moveTo(50_001);

  expect((await sendTried(runtime, "b"))._tag).toBe("Success");

  // Down again, and not started a second time
  inbox.up = false;

  expect((await sendTried(runtime, "c"))._tag).toBe("Failure");
  expect(inbox.started).toBe(1);
  expect(inbox.posts.map((post) => post.key)).toEqual(["ibx_a", "ibx_b"]);

  await runtime.dispose();
});

test("an Inbox that can't be started is InboxUnreachable, never a defect", async () => {
  const runtime = open();

  inbox.up = false;
  inbox.register(false);

  const exit = await sendTried(runtime, "a");

  expect(exit._tag).toBe("Failure");
  expect(JSON.stringify(exit)).toContain("InboxUnreachable");
  expect(inbox.started).toBe(1);

  await runtime.dispose();
});

const unreadFor = (session: string, root: string) =>
  JSON.parse(
    inbox.call("read_thread", { project_path: root }, session).out,
  ).threads.map((row: { unread: boolean }) => row.unread);

test("an address the Inbox stops publishing goes away with none of Upkeep's threads to read, and one that can't be had stays", async () => {
  const runtime = open();
  const thread = inbox.postAs("ses_other", "/repo/a", "Asking");

  inbox.person(thread, "yes");
  inbox.address = "https://inbox.example.test/";

  const tenMinutes = async () => {
    for (const _ of Array.from({ length: 21 })) await passes(runtime);
  };

  await passes(runtime);
  await passes(runtime);

  expect(server.addresses.at(-1)).toStartWith(inbox.address);

  inbox.address = "http://localhost:41234/";
  await tenMinutes();

  expect(server.addresses.at(-1)).toStartWith(inbox.address);
  expect(unreadFor("ses_other", "/repo/a")).toEqual([true]);

  inbox.threads.delete(thread);
  inbox.address = "https://inbox.example.test/";
  await tenMinutes();

  expect(server.addresses.at(-1)).toStartWith("http://localhost:41234/");

  await runtime.dispose();
});

test("the door's own read leaves his reply unread for the session", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "yes");

  await passes(runtime);

  expect(heard()).toHaveLength(1);
  expect(unreadFor("ses_coord", "/repo/a")).toEqual([true]);

  await runtime.dispose();
});

test("an ingest that fails, then a restart, still delivers the reply once", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const reply = inbox.person(thread, "yes")?.id ?? "";

  server.failIngest = 1;

  await passes(runtime);

  expect(heard()).toEqual([]);

  await runtime.dispose();

  const restarted = open();

  await passes(restarted);
  await passes(restarted);

  expect(heard()).toEqual([[reply, "ses_coord", "Coordinator"]]);

  await restarted.dispose();
});

const agentPosts = (thread: string, session: string) =>
  inbox.call("send_message", { body: "Other news", reply_to: thread }, session);

test("his reply while the worker was down, then an agent post before the door's first read, is still routed once", async () => {
  server.sessions = [coordinator()];

  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const first = open();
  const early = inbox.person(thread, "first")?.id ?? "";

  await passes(first);
  await first.dispose();

  // The worker is down for the next events
  agentPosts(thread, "ses_coord");

  const reply = inbox.person(thread, "are you sure?")?.id ?? "";

  agentPosts(thread, "ses_coord");

  const restarted = open();

  await passes(restarted);
  await passes(restarted);

  expect(heard()).toEqual([
    [early, "ses_coord", "Coordinator"],
    [reply, "ses_coord", "Coordinator"],
  ]);

  await restarted.dispose();
});

test("a thread read for the first time, with an agent post after his reply, still passes the reply on", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const reply = inbox.person(thread, "yes")?.id ?? "";

  agentPosts(thread, "ses_coord");

  await passes(runtime);

  expect(heard()).toEqual([[reply, "ses_coord", "Coordinator"]]);

  await runtime.dispose();
});

test("two replies of his in a row, then an agent post, are both passed on", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "old, answered");
  agentPosts(thread, "ses_coord");

  const one = inbox.person(thread, "one")?.id ?? "";
  const two = inbox.person(thread, "two")?.id ?? "";

  agentPosts(thread, "ses_coord");

  await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([one, two]);

  await runtime.dispose();
});

test("an unread reply older than a day is still passed on", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.now = start - 3 * 86_400_000;

  const reply = inbox.person(thread, "while you were away")?.id ?? "";

  await passes(runtime);

  expect(heard()).toEqual([[reply, "ses_coord", "Coordinator"]]);

  await runtime.dispose();
});

test("a reply an agent read first counts as delivered to it, and isn't passed on", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "yes");
  inbox.call("read_thread", { thread_id: thread }, "ses_coord");

  await passes(runtime);

  expect(heard()).toEqual([]);

  await runtime.dispose();
});

test("a session the Inbox wakes itself is left to that wake, which settles the reply", async () => {
  server.sessions = [coordinator()];
  inbox.live.add("ses_coord");

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  const reply = inbox.person(thread, "yes");

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([]);

  // The Inbox's own wake delivers it
  inbox.readBySession.add(thread);

  if (reply !== undefined)
    reply.delivery = { state: "delivered", session: "ses_coord" };

  for (const _ of [1, 2, 3, 4, 5, 6, 7]) await passes(runtime);

  expect(heard()).toEqual([]);

  await runtime.dispose();
});

test("a reply the Inbox's own wake never delivered is passed on after three minutes", async () => {
  server.sessions = [coordinator()];
  inbox.live.add("ses_coord");

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const reply = inbox.person(thread, "yes")?.id ?? "";

  for (const _ of [1, 2, 3, 4, 5]) await passes(runtime);

  expect(heard()).toEqual([]);

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([[reply, "ses_coord", "Coordinator"]]);

  await runtime.dispose();
});

test("a reply another session read first, in a thread sharing the owner, is still passed on to the owner, and one the owner read itself is not", async () => {
  server.sessions = [coordinator(), builder()];

  const runtime = open();
  const taken = inbox.postAs("ses_coord", "/repo/a", "Taken by a worker");
  const own = inbox.postAs("ses_coord", "/repo/a", "Read by the owner");

  const reply = inbox.person(taken, "yes")?.id ?? "";

  inbox.person(own, "yes");

  // The Inbox lists a thread as read once any agent has read it
  inbox.call("read_thread", { thread_id: taken, format: "full" }, "ses_build");
  inbox.call("read_thread", { thread_id: own, format: "full" }, "ses_coord");

  await passes(runtime);

  expect(heard()).toEqual([[reply, "ses_coord", "Coordinator"]]);

  await passes(runtime);

  expect(heard()).toHaveLength(1);

  await runtime.dispose();
});

test("a session that answered his reply in the thread with the Inbox's own tool is not woken by the hand-off", async () => {
  server.sessions = [coordinator()];
  inbox.live.add("ses_coord");

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "yes");

  // It answers without reading the thread, so the Inbox still lists it unread
  inbox.postIn(thread, "ses_coord", "Done");

  for (const _ of [1, 2, 3, 4, 5, 6, 7]) await passes(runtime);

  expect(heard()).toEqual([]);

  const next = inbox.person(thread, "and another")?.id ?? "";

  for (const _ of [1, 2, 3, 4, 5, 6, 7]) await passes(runtime);

  expect(heard()).toEqual([[next, "ses_coord", "Coordinator"]]);

  await runtime.dispose();
});

test("his reply read and answered by an earlier session of the same coordinator is not passed on when a new session posts in the thread", async () => {
  server.sessions = [
    sessionOf("ses_old", {
      role: "coordinator",
      state: "ended",
      directory: "/repo/a",
      endedAt: start - 60 * 60 * 1000,
    }),
    coordinator(),
  ];

  const runtime = open();
  const thread = inbox.postAs("ses_old", "/repo/a", "Asking");

  inbox.person(thread, "approved");

  // The earlier session reads it and replies to it with the Inbox's own tool
  inbox.call("read_thread", { thread_id: thread, format: "full" }, "ses_old");
  inbox.postIn(thread, "ses_old", "Done");

  // Then the new session joins the thread
  inbox.postIn(thread, "ses_coord", "Carrying on", "/repo/a");

  for (const _ of [1, 2, 3, 4]) await passes(runtime);

  expect(heard()).toEqual([]);

  // A reply of his after that is still his, and delivered once
  const next = inbox.person(thread, "and another")?.id ?? "";

  for (const _ of [1, 2, 3, 4, 5, 6, 7]) await passes(runtime);

  expect(heard()).toEqual([[next, "ses_coord", "Coordinator"]]);

  await runtime.dispose();
});

test("his reply read by an earlier session of the same coordinator, without a reply of its own, is not passed on either", async () => {
  server.sessions = [
    sessionOf("ses_old", {
      role: "coordinator",
      state: "ended",
      directory: "/repo/a",
      endedAt: start - 60 * 60 * 1000,
    }),
    coordinator(),
  ];

  const runtime = open();
  const thread = inbox.postAs("ses_old", "/repo/a", "Asking");

  // The new session has joined the thread before he answers
  inbox.postIn(thread, "ses_coord", "Carrying on", "/repo/a");
  inbox.person(thread, "approved");
  inbox.call("read_thread", { thread_id: thread, format: "full" }, "ses_old");

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([]);

  await runtime.dispose();
});

test("his reply read by a coordinator of another owner, or by a worker that did not answer it, is passed on; one a worker answered is not", async () => {
  server.sessions = [
    sessionOf("ses_other", {
      role: "coordinator",
      state: "running",
      directory: "/repo/c",
      coordinator: "someone",
    }),
    coordinator(),
    builder(),
  ];

  const runtime = open();

  const readByOther = inbox.postAs(
    "ses_coord",
    "/repo/a",
    "Read by another coordinator",
  );

  const answeredByWorker = inbox.postAs(
    "ses_coord",
    "/repo/a",
    "Answered by a worker",
  );

  const first = inbox.person(readByOther, "yes")?.id ?? "";

  inbox.person(answeredByWorker, "yes");

  inbox.call(
    "read_thread",
    { thread_id: readByOther, format: "full" },
    "ses_other",
  );
  inbox.call(
    "read_thread",
    { thread_id: answeredByWorker, format: "full" },
    "ses_build",
  );
  inbox.postIn(answeredByWorker, "ses_build", "On it");

  await passes(runtime);

  expect(heard()).toEqual([[first, "ses_coord", "Coordinator"]]);

  await runtime.dispose();
});

test("a withdraw of a card he has picked on but not sent replaces it with the id the Inbox's refusal gives", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  inbox.ask(thread, "q1");
  inbox.person(
    thread,
    "thinking",
    {},
    { drafts: { q1: "Allow for all repos" } },
  );

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: sent.thread,
          message: sent.message,
          reason: "Answered in cli: Allow once",
        }),
      ),
    ),
  );

  expect(
    inbox.threads.get(thread)?.[0]?.questions.map((question) => question.state),
  ).toEqual(["replaced"]);
  expect(inbox.posts.some((post) => post.key?.endsWith(":plain"))).toBe(false);

  await runtime.dispose();
});

test("a withdraw of a card with two picked questions replaces both, and leaves nothing open", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  inbox.ask(thread, "q1");
  inbox.ask(thread, "q2");
  inbox.person(
    thread,
    "thinking",
    {},
    { drafts: { q1: "Allow once", q2: "Allow always" } },
  );

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: sent.thread,
          message: sent.message,
          reason: "Answered in cli: Allow once",
        }),
      ),
    ),
  );

  expect(
    inbox.threads.get(thread)?.[0]?.questions.map((question) => question.state),
  ).toEqual(["replaced", "replaced"]);
  expect(inbox.posts.some((post) => post.key?.endsWith(":plain"))).toBe(false);

  await runtime.dispose();
});

test("a withdraw of a card with one picked question and one still open replaces both in one line", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  inbox.ask(thread, "q1");
  inbox.ask(thread, "q2");
  inbox.person(thread, "thinking", {}, { drafts: { q1: "Allow once" } });

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: sent.thread,
          message: sent.message,
          reason: "Answered in cli: Allow once",
        }),
      ),
    ),
  );

  expect(
    inbox.threads.get(thread)?.[0]?.questions.map((question) => question.state),
  ).toEqual(["replaced", "replaced"]);
  expect(
    inbox.threads.get(thread)?.filter((message) => message.author === "agent"),
  ).toHaveLength(2);

  await runtime.dispose();
});

test("a withdraw of a card whose pick he changes while it is retried replaces that pick's id, not adds beside it", async () => {
  const runtime = open();
  const sent = await runtime.runPromise(sendNew("a"));
  const thread = String(sent.thread);

  inbox.ask(thread, "q1");
  inbox.ask(thread, "q2");
  inbox.person(
    thread,
    "thinking",
    {},
    { drafts: { q1: "Allow once", q2: "Allow always" } },
  );

  // He picks q1 again right after the first refusal, and q2 right after the next
  inbox.afterPickedRefusal.push(
    () => inbox.repick(thread, "q1", "Deny"),
    () => inbox.repick(thread, "q2", "Allow once"),
  );

  await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.withdraw(
        decodeWithdraw({
          thread: sent.thread,
          message: sent.message,
          reason: "Answered in cli: Allow once",
        }),
      ),
    ),
  );

  const questions = inbox.threads.get(thread)?.[0]?.questions ?? [];

  expect(questions.map((question) => question.state)).toEqual([
    "replaced",
    "replaced",
  ]);
  expect(inbox.posts.some((post) => post.key?.endsWith(":plain"))).toBe(false);

  const last = inbox.threads.get(thread)?.at(-1);

  expect(last?.key?.split(":")[2]?.split(",").toSorted()).toEqual([
    `${sent.message}/q1@2`,
    `${sent.message}/q2@2`,
  ]);

  await runtime.dispose();
});

test("a thread for a coordinator whose session is on another machine is not filed under that session's folder", async () => {
  server.sessions = [
    sessionOf("ses_coord", {
      role: "coordinator",
      state: "running",
      directory: "/cache/upkeep/scratch/abc",
      machine: "elsewhere",
    }),
  ];
  server.current.set("general", "ses_coord");

  const runtime = open();

  const filed = await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.send(
        decodeSend({
          key: "a",
          send: {
            subject: "Permissions: general",
            body: "asking",
            coordinator: "general",
          },
        }),
      ),
    ),
  );

  expect(inbox.filed.has(String(filed.thread))).toBe(false);

  await runtime.dispose();
});

test("a card's repeat joins the earlier card while it's open, and is asked again in a new thread once it was answered", async () => {
  const question = [
    "Session asks: bash: git push",
    "",
    ":::question",
    "Session asks: bash: git push",
    "",
    "- [ ] Allow once",
    "- [ ] Deny",
    "",
    ":::",
  ].join("\n");

  const runtime = open();

  const first = await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.send(
        decodeSend({ key: "a", send: { subject: "Asks", body: question } }),
      ),
    ),
  );

  const thread = String(first.thread);

  const repeat = (key: string) =>
    Effect.flatMap(Door, (door) =>
      door.send(decodeSend({ key, send: { thread, body: question } })),
    );

  const joined = await runtime.runPromise(repeat("b"));

  expect(String(joined.message)).toBe(String(first.message));
  expect(String(joined.thread)).toBe(thread);
  expect(inbox.threads.get(thread)).toHaveLength(1);

  // He answers the shared card, so the same question is asked afresh
  inbox.person(thread, "yes", { [`q-${first.message}`]: "Allow once" });

  const again = await runtime.runPromise(repeat("c"));
  const retried = await runtime.runPromise(repeat("c"));

  expect(String(again.thread)).not.toBe(thread);
  expect(String(again.message)).not.toBe(String(first.message));
  expect(String(retried.message)).toBe(String(again.message));
  expect(inbox.threads.get(thread)).toHaveLength(2);
  expect(inbox.threads.get(String(again.thread))?.[0]?.body).toBe(question);

  await runtime.dispose();
});

const change = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");

const sendHeld = (held: string) =>
  Effect.flatMap(Door, (door) =>
    door.send(
      decodeSend({
        key: `ibx_send-${held}`,
        send: { subject: "S", body: "the card", held },
      }),
    ),
  );

test("a held review with a saved diff is sent as a guided review of it, and the card when it has none", async () => {
  server.held.set(
    "held_a",
    reviewOf("held_a", {
      choices: ["approve", "send-back", "drop"],
      diff: change,
      reviewNotes: "Reviewed: no further points",
    }),
  );
  server.held.set(
    "held_b",
    reviewOf("held_b", { choices: ["approve", "drop"] }),
  );
  server.held.set(
    "held_c",
    reviewOf("held_c", {
      choices: ["yes", "no"],
      diff: change,
      kind: "decision",
    }),
  );

  const runtime = open();
  const guided = await runtime.runPromise(sendHeld("held_a"));
  const plain = await runtime.runPromise(sendHeld("held_b"));
  const other = await runtime.runPromise(sendHeld("held_c"));

  expect(inbox.guides).toHaveLength(1);
  expect(inbox.guides[0]).toMatchObject({
    message: String(guided.message),
    patch: change,
    review: true,
  });
  expect(JSON.stringify(inbox.guides[0]?.guide)).toContain(
    "Reviewed: no further points",
  );
  expect(JSON.stringify(inbox.guides[0]?.guide)).toContain("src/a.ts");
  expect(inbox.threads.get(String(plain.thread))?.[0]?.body).toBe("the card");
  expect(inbox.threads.get(String(other.thread))?.[0]?.body).toBe("the card");

  await runtime.dispose();
});

test("his verdict on a guided review rides on his reply as an answer keyed by the review", async () => {
  server.held.set(
    "held_a",
    reviewOf("held_a", {
      choices: ["approve", "send-back", "drop"],
      diff: change,
    }),
  );

  const runtime = open();
  const sent = await runtime.runPromise(sendHeld("held_a"));
  const thread = String(sent.thread);

  server.threads.add(thread);

  const reply = inbox.review(
    thread,
    String(sent.message),
    "changes_requested",
    "Make it smaller",
  );

  await passes(runtime);

  expect(answersOf(reply?.id ?? "")).toEqual({
    [`${sent.message}/verdict`]: "changes_requested",
  });
  expect(
    server.ingested.find((each) => String(each.reply.message) === reply?.id)
      ?.reply.text,
  ).toBe("Make it smaller");

  await runtime.dispose();
});

test("a choice picked with a note keeps the note", () => {
  expect(answerText({ selected: ["Send back"], note: "Smaller, please" })).toBe(
    "Send back\n\nSmaller, please",
  );
  expect(answerText({ selected: ["Approve"] })).toBe("Approve");
  expect(answerText({ other: "Something else" })).toBe("Something else");
});

const card = ":::question\nRun it?\n\n- [ ] Allow\n- [ ] Deny\n:::";

/** The door puts a card into a session's thread, and the server now lists the thread. */
const cardInto = async (runtime: ReturnType<typeof open>, thread: string) => {
  const sent = await runtime.runPromise(
    Effect.flatMap(Door, (door) =>
      door.send(decodeSend({ key: "ibx_card", send: { thread, body: card } })),
    ),
  );

  inbox.ask(thread, "q1");
  server.threads.add(thread);

  return String(sent.message);
};

const readBy = (session: string, thread: string) =>
  inbox.call("read_thread", { thread_id: thread, format: "full" }, session);

test("in a thread two coordinators post in, a verdict on a review carries the session that sent it", async () => {
  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const review = inbox.postIn(thread, "opencode:ses_gone", "Review this");

  server.threads.add(thread);

  const verdict =
    inbox.review(thread, review.id, "approved", "Ship it")?.id ?? "";

  await passes(runtime);
  await runtime.runPromise(TestClock.adjust("15 minutes"));
  await passes(runtime);

  expect(heard()).toEqual([[verdict, null, "Coordinator"]]);
  expect(String(server.ingested[0]?.reply.asker)).toBe("ses_gone");

  await runtime.dispose();
});

test("a card put into a session's thread passes on nothing he wrote there before it, then or after a restart", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "start now");
  readBy("ses_coord", thread);

  // The Inbox's own wake put this one into the session
  const woken = inbox.person(thread, "and this");

  if (woken !== undefined)
    woken.delivery = { state: "delivered", session: "ses_coord" };

  inbox.person(thread, "that too");
  readBy("ses_coord", thread);

  const under = await cardInto(runtime, thread);

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([]);

  const answer =
    inbox.person(thread, "", { q1: "Allow" }, { replyTo: under })?.id ?? "";

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([[answer, null, "Coordinator"]]);
  expect(answersOf(answer)).toEqual({ [`${under}/q1`]: "Allow" });

  await runtime.dispose();

  const restarted = open();

  await passes(restarted);
  await passes(restarted);

  expect(heard().map(([message]) => message)).toEqual([answer, answer]);

  await restarted.dispose();
});

test("in a session's thread with a card, a reply nobody read before it is passed on once with the session, and words under the card then its answer both reach the server", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const unread = inbox.person(thread, "one thing")?.id ?? "";
  const under = await cardInto(runtime, thread);

  const words =
    inbox.person(thread, "what is it?", {}, { replyTo: under })?.id ?? "";

  await passes(runtime);
  await passes(runtime);

  expect(heard()).toEqual([
    [unread, "ses_coord", "Coordinator"],
    [words, null, "Coordinator"],
  ]);

  const answer =
    inbox.person(thread, "", { q1: "Allow" }, { replyTo: under })?.id ?? "";

  agentPosts(thread, "ses_coord");

  const later = inbox.person(thread, "and the other?")?.id ?? "";

  await passes(runtime);
  await passes(runtime);

  expect(heard().slice(2)).toEqual([
    [later, "ses_coord", "Coordinator"],
    [answer, null, "Coordinator"],
  ]);
  expect(answersOf(answer)).toEqual({ [`${under}/q1`]: "Allow" });

  await runtime.dispose();
});

test("a reply under a card that the Inbox delivered itself isn't passed on again, and an answer or a verdict on it still is", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");
  const under = await cardInto(runtime, thread);

  const delivered = (message: ReturnType<typeof inbox.person>) => {
    if (message !== undefined)
      message.delivery = { state: "delivered", session: "ses_coord" };

    return message?.id ?? "";
  };

  delivered(inbox.person(thread, "why?", {}, { replyTo: under }));

  const waiting =
    inbox.person(thread, "and this?", {}, { replyTo: under })?.id ?? "";

  const answer = delivered(
    inbox.person(thread, "", { q1: "Allow" }, { replyTo: under }),
  );

  const verdict = delivered(inbox.review(thread, under, "approved", ""));

  await passes(runtime);
  await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([
    waiting,
    answer,
    verdict,
  ]);

  await runtime.dispose();
});

test("a later look at a thread passes on nothing the first one left as answered", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_coord", "/repo/a", "Asking");

  inbox.person(thread, "old");
  agentPosts(thread, "ses_coord");

  const first = inbox.person(thread, "new")?.id ?? "";

  await passes(runtime);

  const next = inbox.person(thread, "newer")?.id ?? "";

  await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([first, next]);

  await runtime.dispose();
});

/**
 * A card goes into a thread `starter` started; he writes under it, under that
 * message of his and under the thread's first one, then under the card again,
 * and a round of the wide listing goes by.
 */
const repliesAroundCard = async (
  starter: string,
  {
    root = "/repo/a",
    successor,
  }: { readonly root?: string; readonly successor?: string } = {},
) => {
  const runtime = open();
  const thread = inbox.postAs(starter, root, "Asking");

  if (successor !== undefined)
    inbox.postIn(thread, successor, "Taking over", root);

  const under = await cardInto(runtime, thread);

  await passes(runtime);

  const sent = [
    inbox.person(thread, "what is it?", {}, { replyTo: under })?.id ?? "",
    inbox.person(thread, "and one more thing")?.id ?? "",
    inbox.person(thread, "about the rest", {}, { replyTo: thread })?.id ?? "",
  ];

  await passes(runtime);
  await passes(runtime);

  sent.push(
    inbox.person(thread, "and this?", {}, { replyTo: under })?.id ?? "",
  );

  for (let pass = 0; pass < 24; pass += 1) await passes(runtime);

  await runtime.dispose();

  const inOrder = (ids: ReadonlyArray<string | undefined>) =>
    ids.toSorted((a, b) => String(a).localeCompare(String(b)));

  return {
    sent: inOrder(sent),
    passedOn: inOrder(heard().map(([message]) => String(message))),
  };
};

test("with a card in it, every reply in a watched session's thread is passed on once", async () => {
  server.sessions = [coordinator()];

  const { sent, passedOn } = await repliesAroundCard("ses_coord");

  expect(passedOn).toEqual(sent);
});

test("with a card in it, a reply in a thread whose starter is no longer watched is still passed on once", async () => {
  server.sessions = [coordinator()];

  const { sent, passedOn } = await repliesAroundCard("ses_old");

  expect(passedOn).toEqual(sent);
});

test("with a card in it, a reply in a thread a successor took over is passed on once", async () => {
  server.sessions = [coordinator()];

  const { sent, passedOn } = await repliesAroundCard("ses_old", {
    successor: "ses_coord",
  });

  expect(passedOn).toEqual(sent);
});

test("with a card in it, a reply for a builder that posted under another folder is passed on once", async () => {
  server.sessions = [builder()];

  const { sent, passedOn } = await repliesAroundCard("ses_build", {
    root: "/repo/other",
  });

  expect(passedOn).toEqual(sent);
});

test("with a card in it, a reply an agent already had is never passed on by the door", async () => {
  server.sessions = [coordinator()];

  const runtime = open();
  const thread = inbox.postAs("ses_old", "/repo/a", "Asking");

  await cardInto(runtime, thread);

  const delivered = inbox.person(thread, "one", {}, { replyTo: thread });

  if (delivered !== undefined)
    delivered.delivery = { state: "delivered", session: "ses_old" };

  inbox.person(thread, "two", {}, { replyTo: thread });
  readBy("ses_old", thread);

  inbox.person(thread, "three", {}, { replyTo: thread });
  inbox.postIn(thread, "ses_old", "Done");

  const nobody =
    inbox.person(thread, "four", {}, { replyTo: thread })?.id ?? "";

  for (let pass = 0; pass < 24; pass += 1) await passes(runtime);

  expect(heard().map(([message]) => message)).toEqual([nobody]);

  await runtime.dispose();
});
