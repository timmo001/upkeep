/**
 * The page's watch on the server's version: a hidden page asks nothing, a page
 * shown again asks once at once, the 20-second poll runs only while it's
 * showing, and a watch that has told the page asks nothing more; the socket's
 * reconnecting waits for good once it has. A swapped build and the package of
 * its commit are one build.
 */
import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { protocol } from "@upkeep/api/protocol";
import { isOtherBuild } from "./build-version.ts";
import { reconnecting } from "./remote.ts";
import { versionWatch, type Visibility } from "./version.ts";

const own = "0.87.0.r200.gabc1234";
const servers: Array<{ readonly stop: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((started) => started.stop()));
});

/** A server whose health route answers `running()`, counting the questions. */
const server = (running: () => string) => {
  const asked = { count: 0 };

  const started = Bun.serve({
    port: 0,
    fetch: () => {
      asked.count += 1;

      return Response.json({ version: running(), protocol });
    },
  });

  servers.push(started);

  return { asked, url: started.url.href };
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

/**
 * Waits in real time, at least 5 ms and at most a second, until `done` holds:
 * the fetches and the promises behind them, which no clock drives, have run.
 */
const settle = (done: () => boolean = () => true) =>
  Effect.promise(() => Bun.sleep(5)).pipe(
    Effect.repeat({ until: done, times: 200 }),
  );

test("a hidden page asks nothing, a page shown again asks once at once, then every 20 seconds while it shows, and nothing once it has told the page", async () => {
  let running = own;
  const { asked, url } = server(() => running);
  const told: Array<string> = [];
  const { state, visibility } = page();

  const watch = versionWatch(url, {
    own,
    visibility,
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
        yield* settle();
        yield* note;

        // Shown: one question at once
        state.hidden = false;
        state.shown?.();
        yield* settle(() => asked.count >= 1);
        yield* note;

        // Still showing: the poll asks again after 20 seconds
        yield* TestClock.adjust("20 seconds");
        yield* settle(() => asked.count >= 2);
        yield* note;

        // Hidden again: the poll's next turns ask nothing
        state.hidden = true;
        yield* TestClock.adjust("60 seconds");
        yield* settle();
        yield* note;

        // The server moves on, and the page is shown: it asks, and tells the page
        running = "0.88.0.r201.gdef5678";
        state.hidden = false;
        state.shown?.();
        yield* settle(watch.changed);
        yield* note;

        // Told: neither the poll nor showing the page asks again
        yield* TestClock.adjust("60 seconds");
        state.shown?.();
        yield* settle();
        yield* note;

        return counts;
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  expect(count).toEqual([0, 1, 2, 2, 3, 3]);
  expect(told).toEqual(["0.88.0.r201.gdef5678"]);
  expect(watch.changed()).toBe(true);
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
