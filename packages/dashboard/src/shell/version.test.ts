/**
 * The page's watch on the server's version: a hidden page asks nothing, a page
 * shown again asks once at once, the 20-second poll runs only while it's
 * showing, and a watch that has told the page asks nothing more; the socket's
 * reconnecting waits for good once it has. A swapped build and the package of
 * its commit are one build. The watch reads the version through a reader the
 * test gives it, which counts each question as it's asked and answers without
 * a socket, so nothing here waits on real time; the production reader is
 * checked once against a real server.
 */
import { afterEach, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { protocol } from "@upkeep/api/protocol";
import { isOtherBuild } from "./build-version.ts";
import { reconnecting } from "./remote.ts";
import { serverVersion, versionWatch, type Visibility } from "./version.ts";

const own = "0.87.0.r200.gabc1234";
const other = "0.88.0.r201.gdef5678";
const servers: Array<{ readonly stop: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((started) => started.stop()));
});

/**
 * A reader of the server's version that counts the questions in the step they
 * are asked, then answers `running()` once `gate` is open, at once by default.
 */
const reader = (
  running: () => string,
  gate: Deferred.Deferred<void> | undefined = undefined,
) => {
  const asked = { count: 0 };

  const read = () =>
    Effect.sync(() => {
      asked.count += 1;
    }).pipe(
      Effect.andThen(gate === undefined ? Effect.void : Deferred.await(gate)),
      Effect.andThen(Effect.sync(running)),
    );

  return { asked, read };
};

interface PageState {
  hidden: boolean;
  shown: (() => void) | undefined;
}

const page = () => {
  const state: PageState = {
    hidden: true,
    shown: undefined,
  };

  const visibility: Visibility = {
    hidden: () => state.hidden,
    onShown: (call) => {
      state.shown = call;

      return () => {
        state.shown = undefined;
      };
    },
  };

  return { state, visibility };
};

test("a hidden page asks nothing, a page shown again asks once at once, then every 20 seconds while it shows, and nothing once it has told the page", async () => {
  let running = own;
  const { asked, read } = reader(() => running);
  const told: Array<string> = [];
  const { state, visibility } = page();

  const watch = versionWatch("http://upkeep.test", {
    own,
    visibility,
    read,
    onChanged: (version) => told.push(version),
  });

  const count = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(watch.layer);

        const counts: Array<number> = [];
        const note = Effect.sync(() => counts.push(asked.count));

        // Hidden: a minute passes and nothing is asked, not even when the socket's failing asks
        yield* TestClock.adjust("60 seconds");
        yield* watch.check;
        yield* note;

        // Shown: one question at once
        state.hidden = false;
        state.shown?.();
        yield* note;

        // Still showing: the poll asks again after 20 seconds
        yield* TestClock.adjust("20 seconds");
        yield* note;

        // Hidden again: the poll's next turns ask nothing
        state.hidden = true;
        yield* TestClock.adjust("60 seconds");
        yield* note;

        // The server moves on, and the page is shown: it asks, and tells the page
        running = other;
        state.hidden = false;
        state.shown?.();
        yield* note;

        // Told: neither the poll nor showing the page asks again
        yield* TestClock.adjust("60 seconds");
        state.shown?.();
        yield* note;

        return counts;
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  expect(count).toEqual([0, 1, 2, 2, 3, 3]);
  expect(told).toEqual([other]);
  expect(watch.changed()).toBe(true);
});

test("checks that overlap on a changed build tell the page once", async () => {
  const told: Array<string> = [];
  const { visibility, state } = page();
  state.hidden = false;

  const asking = await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const { asked, read } = reader(() => other, gate);

      const watch = versionWatch("http://upkeep.test", {
        own,
        visibility,
        read,
        onChanged: (version) => told.push(version),
      });

      const first = yield* Effect.forkChild(watch.check, {
        startImmediately: true,
      });

      const second = yield* Effect.forkChild(watch.check, {
        startImmediately: true,
      });

      const overlapping = asked.count;

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      return overlapping;
    }),
  );

  expect(asking).toBe(2);
  expect(told).toEqual([other]);
});

test("the server's version is read from its health route, and nothing when it doesn't answer", async () => {
  const answering = Bun.serve({
    port: 0,
    fetch: () => Response.json({ version: own, protocol }),
  });

  const failing = Bun.serve({
    port: 0,
    fetch: () => new Response("no", { status: 500 }),
  });

  servers.push(answering, failing);

  expect(await serverVersion(answering.url.href)).toBe(own);
  expect(await serverVersion(failing.url.href)).toBeUndefined();
});

test("a swapped build and the package of its commit are one build, and any other commit is another", () => {
  expect(isOtherBuild("0.87.0.r200.gabc1234", "0.0.0.r1.gabc1234-swap")).toBe(
    false,
  );

  expect(isOtherBuild("0.0.0.r1.gabc1234-swap", "0.87.0.r200.gabc1234")).toBe(
    false,
  );

  expect(isOtherBuild("0.87.0.r200.gdef5678", "0.87.0.r200.gabc1234")).toBe(
    true,
  );

  expect(isOtherBuild("dev", "0.87.0.r200.gabc1234")).toBe(false);
  expect(isOtherBuild("0.87.0.r200.gabc1234", "dev")).toBe(false);
});

test("the socket reconnects until the page has been told the server is on another build, then waits", async () => {
  const attempts = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const changed = yield* Ref.make(false);
        const tries = yield* Ref.make(0);
        const watch = { changed: () => Ref.getUnsafe(changed) };

        const fiber = yield* Ref.update(tries, (count) => count + 1).pipe(
          Effect.andThen(Effect.fail("refused")),
          Effect.retry(reconnecting(watch)),
          Effect.forkScoped,
        );

        yield* TestClock.adjust("30 seconds");

        const before = yield* Ref.get(tries);

        yield* Ref.set(changed, true);

        // The attempt already waiting goes out; none after it
        yield* TestClock.adjust("60 seconds");
        yield* TestClock.adjust("60 seconds");

        const after = yield* Ref.get(tries);

        yield* Fiber.interrupt(fiber);

        return { before, after };
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  expect(attempts.before).toBeGreaterThan(3);
  expect(attempts.after - attempts.before).toBeLessThanOrEqual(1);
});
