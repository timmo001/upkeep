/**
 * The client against the in-memory service, which refuses what the live
 * OpenCode 2 refuses: a cursor combined with an order, and a wrong password.
 * Checks that a long transcript reads in full over its pages, that a service
 * restarted with a new password is found again from the registration, and
 * that an event stream asked for some types gets only those.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the client under test */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Fiber, Layer, Stream } from "effect";
import { OpenCode } from "./Client.ts";
import {
  FakeOpenCode,
  layerClient,
  layerPlatform,
  register,
} from "./testing.ts";

let root = "";
let fake = new FakeOpenCode();

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/oc-service-`);
  fake = new FakeOpenCode();
  register(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const run = <A, E>(effect: Effect.Effect<A, E, OpenCode>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        layerClient(fake).pipe(Layer.provideMerge(layerPlatform(root))),
      ),
    ),
  );

test("a transcript longer than a page reads in full over its cursors", async () => {
  const session = fake.seed({ title: "t", directory: "/d", metadata: {} });

  for (let n = 0; n < 120; n++) fake.write(session.id, "user", `m${n}`);

  const ids = await run(
    Effect.gen(function* () {
      const oc = yield* OpenCode;
      const found: Array<string> = [];
      let cursor: string | undefined;

      for (let pages = 0; pages < 10; pages++) {
        const page = yield* oc.messages(session.id, {
          order: "desc",
          limit: 50,
          cursor,
        });

        found.push(...page.messages.map((message) => message.id));
        cursor = page.next;

        if (cursor === undefined) break;
      }

      return found;
    }),
  );

  expect(ids.length).toBe(120);
  expect(new Set(ids).size).toBe(120);
  expect(ids).toEqual(
    session.messages.map((message) => message.id).toReversed(),
  );
});

test("a service back on the same port with a new password is found again", async () => {
  const exit = await run(
    Effect.gen(function* () {
      const oc = yield* OpenCode;
      const before = yield* oc.list();

      fake.password = "rotated";
      register(root, undefined, "rotated");

      const after = yield* oc.list();

      return { before: before.length, after: after.length };
    }),
  );

  expect(exit).toEqual({ before: 0, after: 0 });
});

test("a password that is wrong after a fresh read is refused, not retried forever", async () => {
  fake.password = "other";

  const calls = await run(
    Effect.gen(function* () {
      const oc = yield* OpenCode;

      yield* oc.list().pipe(Effect.ignore);

      return fake.count("GET api/session");
    }),
  );

  expect(calls).toBe(2);
});

test("an event stream asked for some types gets only those", async () => {
  const session = fake.seed({ title: "t", directory: "/d", metadata: {} });

  const seen = await run(
    Effect.gen(function* () {
      const oc = yield* OpenCode;

      const fiber = yield* oc
        .events(session.id, ["session.step.ended"])
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      while (fake.subscribers() === 0) yield* Effect.sleep("5 millis");

      fake.emit(session.id, "session.text.delta");
      fake.emit(session.id, "session.step.ended");

      const events = yield* Fiber.join(fiber);

      return events.map((event) => event.type);
    }),
  );

  expect(seen).toEqual(["connected", "session.step.ended"]);
});
