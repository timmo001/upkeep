/**
 * The relay against an in-memory OpenCode and Held's real `layerSql`: a
 * permission whose withdraw failed stays held, and is withdrawn on a later
 * pass instead of being forgotten with an open item left behind; and an
 * answer seen by two passes at once is replied to OpenCode once. A session
 * the server doesn't know yet is looked at again, never given up on, whether
 * or not it's marked, and a child keeps its own title.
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

  return { base, relay, session, recording };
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

test("a session the server learns of after the first pass is observed on a later one, marked or not", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const started = fake.seed({
    title: "Started",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "Started" } },
  });

  const linked = fake.seed({ title: "Linked", directory: "/d", metadata: {} });

  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(0);

  recording.known.add(started.id);
  recording.known.add(linked.id);

  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(
    Object.fromEntries(
      recording.observed.map((each) => [each.session, each.title]),
    ),
  ).toEqual({ [started.id]: "Started", [linked.id]: "Linked" });

  await base.dispose();
});

test("a session the server still doesn't know after two minutes is looked at again every five", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);
  const lost = fake.seed({ title: "Lost", directory: "/d", metadata: {} });

  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust("3 minutes"));
  await base.runPromise(pass);

  recording.known.add(lost.id);

  await base.runPromise(TestClock.adjust("1 minute"));
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(0);

  await base.runPromise(TestClock.adjust("4 minutes"));
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(1);
  expect(`${recording.observed[0]?.session}`).toBe(lost.id);

  await base.dispose();
});

test("a child keeps its own title and is observed with it, whatever marking it inherited", async () => {
  const { base, relay, session, recording } = open(0);
  const { pass } = await base.runPromise(relay);

  const child = fake.seed({
    title: "Look at the gate",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
    parentID: session.id,
  });

  recording.known.add(child.id);

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(child.title).toBe("Look at the gate");
  expect(
    recording.observed
      .filter((each) => each.session === child.id)
      .map((each) => each.title),
  ).toEqual(["Look at the gate"]);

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
