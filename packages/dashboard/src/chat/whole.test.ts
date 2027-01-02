import { expect, test } from "bun:test";
import { SessionId } from "@upkeep/api/ids";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { Effect, Layer, ManagedRuntime } from "effect";
import { Wholes } from "./whole.ts";

test("a read that breaks says so, and is asked for again on Try again", async () => {
  let asked = 0;
  let redrawn = Promise.withResolvers<void>();

  const remote = ManagedRuntime.make(
    Layer.mock(SessionsService.Service, {
      message: () =>
        Effect.suspend(() => {
          asked++;

          return Effect.die("the socket closed");
        }),
    }),
  );

  const wholes = new Wholes(() => redrawn.resolve());

  const wanted = {
    remote,
    session: SessionId.make("ses_broken"),
    message: "msg_1",
    key: "tool_1",
    sign: "1",
  };

  wholes.read(wanted);
  await redrawn.promise;

  expect(wholes.read(wanted).failed).toBe("Couldn't read this.");

  // Try again redraws at once, so the next answer is waited for after it
  wholes.retry(wanted.key);
  redrawn = Promise.withResolvers<void>();
  wholes.read(wanted);
  await redrawn.promise;

  expect(asked).toBe(2);
  expect(wholes.read(wanted).failed).toBe("Couldn't read this.");

  await remote.dispose();
});
