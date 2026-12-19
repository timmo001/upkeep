/**
 * The door and its watcher against an in-memory Inbox that refuses what the
 * live one does: a retried send into a thread (its key must keep its
 * `reply_to`), a withdraw (`supersedes` is a list, and a refusal's code
 * survives a long message), and the answers on his replies (sent ones only,
 * across messages, each passed once).
 */
import { beforeEach, expect, test } from "bun:test";
import { KeyedInboxSend, InboxWithdraw } from "@upkeep/api/channel";
import { Context, Effect, Layer, ManagedRuntime, Schema } from "effect";
import { TestClock } from "effect/testing";
import { layerOf } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { Door } from "../runtime/Ports.ts";
import { layer as doorLayer } from "./Door.ts";
import { FakeInbox, Server, machine, sessionOf } from "./testing.ts";
import { make as makeWatcher } from "./Watcher.ts";

const start = Date.parse("2026-03-10T12:00:00Z");

const decodeSend = Schema.decodeUnknownSync(KeyedInboxSend);
const decodeWithdraw = Schema.decodeUnknownSync(InboxWithdraw);

let inbox = new FakeInbox();
let server = new Server();

beforeEach(() => {
  inbox = new FakeInbox();
  server = new Server();
  inbox.now = start;
});

interface Watcher {
  readonly pass: Effect.Effect<void>;
}

const Watch = Context.Service<Watcher, Watcher>("DoorTest/Watcher");

const open = () =>
  ManagedRuntime.make(
    Layer.mergeAll(doorLayer, Layer.effect(Watch, makeWatcher)).pipe(
      Layer.provideMerge(server.layer),
      Layer.provideMerge(inbox.spawner),
      Layer.provideMerge(
        Layer.succeed(Identity, Identity.of({ machine, version: "0" })),
      ),
      Layer.provideMerge(layerOf({})),
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

const sendNew = (key: string) =>
  Effect.flatMap(Door, (door) =>
    door.send(decodeSend({ key, send: { subject: "S", body: "asking" } })),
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
  expect(
    inbox.posts.filter((post) => post.key === `withdraw:${sent.message}`),
  ).toHaveLength(2);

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

  expect(answersOf(answered?.id ?? "")).toEqual({ q1: "yes", q2: "no" });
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

test("a live coordinator is also looked for in every folder of the Inbox, every two minutes, and a worker only in its own", async () => {
  server.sessions = [coordinator(), builder()];

  const runtime = open();
  const first = inbox.postAs("ses_coord", "/repo/other", "First");

  inbox.person(first, "one");
  inbox.person(inbox.postAs("ses_build", "/repo/other", "Not mine"), "two");

  await passes(runtime);

  expect(heardFrom()).toEqual(["ses_coord"]);

  inbox.person(inbox.postAs("ses_coord", "/repo/other", "Second"), "three");

  for (const _ of [1, 2, 3]) await passes(runtime);

  expect(heard()).toHaveLength(1);

  await passes(runtime);

  expect(heardFrom()).toEqual(["ses_coord", "ses_coord"]);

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

const unreadFor = (session: string, root: string) =>
  JSON.parse(
    inbox.call("read_thread", { project_path: root }, session).out,
  ).threads.map((row: { unread: boolean }) => row.unread);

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
