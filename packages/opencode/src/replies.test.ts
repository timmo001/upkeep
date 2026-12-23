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
