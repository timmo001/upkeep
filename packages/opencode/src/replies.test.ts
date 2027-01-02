/**
 * Inbox replies to a coordinator's replaced session, against a stand-in for the
 * binary: one is passed on once and leaves a stub, other prompts and sessions
 * are untouched, and one that can't be passed on isn't lost.
 */
import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { make, stub } from "./replies";
import type { Call } from "./sessions";

const ended = { role: "coordinator", state: "ended" };

const text =
  "Plannotator Inbox: Swap the server (msg_1)\nYes, go ahead.\n\n[thread t_1]";

/** A binary that answers `sessions.get` with `session`, fails a wake with `refused`, and records each wake. */
const binary =
  (
    session: { role: string; state: string } | undefined,
    wakes: Array<unknown> = [],
    refused?: string,
  ): Call =>
  (_service, op, input) => {
    if (op === "get")
      return session === undefined
        ? Effect.fail({ message: "RpcClientError" })
        : Effect.succeed(session);

    wakes.push(input);

    return refused === undefined
      ? Effect.succeed(null)
      : Effect.fail({ message: refused });
  };

const prompt = (source = "plannotator-inbox") => ({
  sessionID: "ses_old",
  metadata: { source },
  prompt: { text },
});

test("a reply to an ended coordinator session is passed on whole, and the old one gets the stub", async () => {
  const wakes: Array<unknown> = [];
  const replies = make(binary(ended, wakes));
  const event = prompt();

  await Effect.runPromise(replies.onPrompt(event));

  expect(wakes).toEqual([
    { session: "ses_old", reason: "reply", message: text },
  ]);
  expect(event.prompt.text).toBe(stub);
  expect(replies.takeStub("ses_old")).toBe(true);
  expect(replies.takeStub("ses_old")).toBe(false);
});

test("a live session, a worker's, another prompt and an unknown session are untouched", async () => {
  const wakes: Array<unknown> = [];

  for (const [session, source] of [
    [{ role: "coordinator", state: "idle" }, "plannotator-inbox"],
    [{ role: "worker", state: "ended" }, "plannotator-inbox"],
    [ended, "typed"],
    [undefined, "plannotator-inbox"],
  ] as const) {
    const replies = make(binary(session, wakes));
    const event = prompt(source);

    await Effect.runPromise(replies.onPrompt(event));

    expect(event.prompt.text).toBe(text);
    expect(replies.takeStub("ses_old")).toBe(false);
  }

  expect(wakes).toEqual([]);
});

test("a reply that can't be passed on fails, and one with no successor goes through", async () => {
  const failing = prompt();

  const failed = await Effect.runPromiseExit(
    make(binary(ended, [], "NoRunner")).onPrompt(failing),
  );

  expect(Exit.isFailure(failed)).toBe(true);
  expect(failing.prompt.text).toBe(text);

  const replies = make(binary(ended, [], 'SessionEnded\nsession="ses_old"'));
  const event = prompt();

  await Effect.runPromise(replies.onPrompt(event));

  expect(event.prompt.text).toBe(text);
  expect(replies.takeStub("ses_old")).toBe(false);
});

test("a quoted heading marks no reply as passed on, so the real one still is", async () => {
  const quoted = "Plannotator Inbox: Quoted (msg_2)\nthis one";

  const several = [
    "Plannotator Inbox: 2 messages from the person in one thread, oldest first. Read them all.",
    "Plannotator Inbox: One (msg_3)\nyes",
    `Plannotator Inbox: Two (msg_4)\n\n---\n\n${quoted}`,
  ];

  const wakes: Array<unknown> = [];
  const replies = make(binary(ended, wakes));

  const send = async (body: string) => {
    const event = prompt();

    event.prompt.text = body;

    await Effect.runPromise(replies.onPrompt(event));
  };

  await send(`${text}\n${quoted}`);
  await send(`${several[0]}\n\n${several[1]}\n\n---\n\n${several[2]}`);
  await send(quoted);

  expect(wakes).toHaveLength(3);

  // Without a quote in it, each message's reply is read and counts as passed on
  await send(
    `${several[0]}\n\n${several[1]}\n\n---\n\nPlannotator Inbox: Five (msg_5)`,
  );
  await send(several[1] ?? "");

  expect(wakes).toHaveLength(4);
});

test("two copies of a reply at once are passed on once, and both fail when it couldn't be", async () => {
  for (const refused of [undefined, "NoRunner"]) {
    const wakes: Array<unknown> = [];
    const answer = binary(ended, wakes, refused);

    const replies = make((service, op, input) =>
      Effect.andThen(Effect.yieldNow, answer(service, op, input)),
    );

    const both = await Promise.all(
      [prompt(), prompt()].map((event) =>
        Effect.runPromiseExit(replies.onPrompt(event)),
      ),
    );

    expect(wakes).toHaveLength(1);
    expect(both.map(Exit.isSuccess)).toEqual(
      refused === undefined ? [true, true] : [false, false],
    );
  }
});

test("the same reply sent again is passed on only once", async () => {
  const wakes: Array<unknown> = [];
  const replies = make(binary(ended, wakes));
  const again = prompt();

  again.prompt.text = `${text}\n\nIf this same reply (msg_1) already appears above, it is a repeat; answer it once.`;

  await Effect.runPromise(replies.onPrompt(prompt()));
  await Effect.runPromise(replies.onPrompt(again));

  expect(wakes).toHaveLength(1);
  expect(again.prompt.text).toBe(stub);
});

test("an automation's run on an ended coordinator session is passed on once, and its step doesn't run", async () => {
  const wakes: Array<unknown> = [];
  const replies = make(binary(ended, wakes));
  const run = { sessionID: "ses_slept", id: "msg_aut_1", text: "Check CI" };

  // Every instance of the plugin hears the run
  await Effect.runPromise(replies.onAutomation(run));
  await Effect.runPromise(make(binary(ended, wakes)).onAutomation(run));
  await Effect.runPromise(replies.settled("ses_slept"));

  expect(wakes).toEqual([
    { session: "ses_slept", reason: "reply", message: "Check CI" },
  ]);
  expect(replies.takeStub("ses_slept")).toBe(true);
  expect(replies.takeStub("ses_slept")).toBe(false);
});

test("an automation's run on a live session is left to it", async () => {
  const wakes: Array<unknown> = [];
  const replies = make(binary({ role: "coordinator", state: "idle" }, wakes));

  await Effect.runPromise(
    replies.onAutomation({
      sessionID: "ses_live",
      id: "msg_aut_2",
      text: "Check CI",
    }),
  );

  expect(wakes).toEqual([]);
  expect(replies.takeStub("ses_live")).toBe(false);
});
