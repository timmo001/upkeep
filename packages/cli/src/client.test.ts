/**
 * The CLI's client. An address that isn't a URL fails as `ConnectionInvalid`,
 * a typed error the command prints, rather than a `TypeError` thrown while the
 * layer is made. And a server that never answers fails a call, as a dropped
 * link does, after that operation's limit.
 */
import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { ConnectionInvalid, layer } from "./client.ts";
import { run } from "./ops/run.ts";
import { operations } from "./ops/table.ts";

const build = (server: string) =>
  Effect.runPromise(
    Effect.scoped(
      Layer.build(layer({ server, token: Redacted.make("upk_x") })),
    ).pipe(Effect.exit),
  );

test("an address that isn't a URL fails as ConnectionInvalid, not a throw", async () => {
  const exit = await build("not a url");

  const failure = Exit.isFailure(exit)
    ? Option.getOrUndefined(Exit.findErrorOption(exit))
    : undefined;

  expect(failure).toBeInstanceOf(ConnectionInvalid);
  expect(failure?.message).toContain("not a url");
});

test("a server address builds", async () => {
  expect(Exit.isSuccess(await build("https://upkeep.example"))).toBe(true);
});

test("a silent link fails a quick call after a minute, retried, and a start after fifteen, sent once", async () => {
  let sent = 0;

  const silent = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => {
      sent += 1;

      return Effect.never;
    }),
  );

  const failedAfter = (tag: string, input: Record<string, string> | null) =>
    Effect.gen(function* () {
      const op = operations.find((each) => each.tag === tag);

      if (op === undefined) return yield* Effect.die(`no ${tag}`);

      const call = yield* run(op, input, { retries: 1 }).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      let minutes = 0;

      while (call.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 minute");
        minutes += 1;
      }

      const error = yield* Fiber.join(call);

      return { minutes, sent, error };
    });

  const [quick, start] = await Effect.runPromise(
    Effect.all([
      failedAfter("machines.list", null),
      failedAfter("sessions.start", {
        title: "Fix it",
        role: "builder",
        why: "Asked",
        prompt: "Go",
      }),
    ]).pipe(
      Effect.provide(
        layer({
          server: "https://upkeep.example",
          token: Redacted.make("upk_x"),
          http: silent,
        }),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );

  // Twice the minute, and the pause between
  expect(quick).toMatchObject({ minutes: 3, sent: 2 });
  expect(start).toMatchObject({ minutes: 15, sent: 3 });

  for (const each of [quick, start])
    expect(each.error.failure).toHaveProperty("_tag", "RpcClientError");
});
