/**
 * The relay against an in-memory OpenCode and Held's real `layerSql`: a
 * permission whose withdraw failed stays held, and is withdrawn on a later
 * pass instead of being forgotten with an open item left behind; and an
 * answer seen by two passes at once is replied to OpenCode once.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Service as HeldService } from "@upkeep/api/held/Service";
import { FakeOpenCode } from "@upkeep/opencode-client/testing";
import { Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { layer, newRecording } from "./testing.ts";
import { make } from "./Watcher.ts";

const replyRoute = "POST api/session/:id/permission/:id/reply";

let root = "";
let fake = new FakeOpenCode();

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/relay-test-`);
  fake = new FakeOpenCode();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The relay over a Held whose first `withdrawFailures` withdraws fail. */
const open = (withdrawFailures: number) => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  let failures = withdrawFailures;

  const relay = Effect.gen(function* () {
    const real = yield* HeldService;

    const flaky = HeldService.of({
      ...real,
      withdraw: (input) =>
        failures-- > 0
          ? Effect.die("Held is unreachable")
          : real.withdraw(input),
    });

    return yield* make.pipe(Effect.provideService(HeldService, flaky));
  });

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);

  return { base, relay, session };
};

const held = Effect.flatMap(HeldService, (service) =>
  service.list({
    kinds: ["permission"],
    states: ["open", "answered", "withdrawn"],
  }),
);

test("a permission whose withdraw failed stays held and is withdrawn on a later pass", async () => {
  const { base, relay, session } = open(1);
  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");

  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust("70 seconds"));
  await base.runPromise(pass);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "open",
  ]);

  fake.dismiss(session.id);

  await base.runPromise(pass);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "open",
  ]);

  await base.runPromise(pass);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "withdrawn",
  ]);

  await base.dispose();
});

test("an answer two passes see at once is replied to OpenCode once", async () => {
  const { base, relay, session } = open(0);
  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");

  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust("70 seconds"));
  await base.runPromise(pass);

  const [item] = await base.runPromise(held);

  if (item === undefined) throw new Error("The permission wasn't held");

  await base.runPromise(
    Effect.flatMap(HeldService, (service) =>
      service.answer({
        held: item.id,
        choice: "allow-once",
        from: "dashboard",
      }),
    ),
  );

  await base.runPromise(
    Effect.all([pass, pass, pass], { concurrency: "unbounded" }),
  );

  expect(fake.count(replyRoute)).toBe(1);
  expect(fake.replies).toHaveLength(1);

  await base.dispose();
});
