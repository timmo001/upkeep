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
import { FakeInbox, Server, machine } from "./testing.ts";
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
