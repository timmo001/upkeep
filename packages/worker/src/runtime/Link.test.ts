/**
 * The link's reconnect backoff against a test clock: a link that stayed up for
 * a minute starts the next wait from the bottom (about 200 ms), where a run of
 * failed dials had grown it. The server's end isn't served; the link only
 * needs the socket to stay open and then close. Then the real dial over Bun's
 * own WebSocket, which no stand-in shows: large writes at once all end.
 */
import { BunSocket } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import {
  Clock,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { type Dial, layer, layerDial, Link } from "./Link.ts";
import { clockFrom, newNet } from "./testing.ts";

const start = Date.parse("2026-03-10T12:00:00Z");

test("a link that stayed up for a minute redials after the shortest wait, not the grown one", async () => {
  const scope = Scope.makeUnsafe();

  const built = await Effect.runPromise(
    Effect.gen(function* () {
      const net = yield* newNet;
      const dials: Array<number> = [];

      const dial: Dial = Effect.gen(function* () {
        dials.push(yield* Clock.currentTimeMillis);

        return yield* net.dial;
      });

      const context = yield* Layer.buildWithScope(
        layerDial(dial).pipe(Layer.provideMerge(clockFrom(start))),
        scope,
      );

      return { net, dials, context };
    }),
  );

  const run = <A, E>(effect: Effect.Effect<A, E, TestClock.TestClock | Link>) =>
    Effect.runPromise(Effect.provide(effect, built.context));

  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await run(Effect.yieldNow);
  };

  const tick = async (millis: number, step: number) => {
    for (let spent = 0; spent < millis; spent += step) {
      await run(TestClock.adjust(step));
      await settle();
    }
  };

  // Failed dials grow the wait: 200 ms, 400, 800, 1.6 s, 3.2 s
  built.net.reachable = false;
  await settle();
  await tick(8_000, 100);

  expect(built.dials.length).toBeGreaterThanOrEqual(4);

  built.net.reachable = true;
  await tick(10_000, 100);

  const pair = built.net.pairs.at(-1);

  expect(pair).toBeDefined();
  expect(pair?.isClosed()).toBe(false);

  await tick(61_000, 1_000);

  expect(built.net.pairs).toHaveLength(1);

  const before = built.dials.length;
  const closedAt = await run(Clock.currentTimeMillis);

  await Effect.runPromise(pair?.close ?? Effect.void);
  await settle();
  await tick(1_000, 20);

  const next = built.dials.at(before);

  expect(next).toBeDefined();
  expect((next ?? 0) - closedAt).toBeLessThanOrEqual(260);

  await Effect.runPromise(Scope.close(scope, Exit.void));
});

test("large answers written at once over Bun's own WebSocket all end, so a worker can stop", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, self) =>
      self.upgrade(request) ? undefined : new Response("no", { status: 400 }),
    websocket: { message: () => {} },
  });

  const ended = await Effect.runPromise(
    Effect.gen(function* () {
      const link = yield* Link;

      yield* Stream.runHead(link.ups);

      const writer = yield* link.calls.writer;

      // Uninterruptible, as Effect's RPC server sends an answer
      const writes = yield* Effect.forkDetach(
        Effect.forEach(
          Array.from({ length: 8 }),
          () => Effect.uninterruptible(writer.write("x".repeat(3_000_000))),
          { concurrency: "unbounded", discard: true },
        ),
      );

      return yield* Effect.raceFirst(
        Effect.as(writes.pipe(Fiber.await), true),
        Effect.as(Effect.sleep("3 seconds"), false),
      );
    }).pipe(
      Effect.provide(
        layer({
          server: `http://127.0.0.1:${server.port}`,
          token: Redacted.make("upk_test"),
        }).pipe(Layer.provide(BunSocket.layerWebSocketConstructor)),
      ),
      Effect.scoped,
    ),
  );

  await server.stop(true);

  expect(ended).toBe(true);
});
