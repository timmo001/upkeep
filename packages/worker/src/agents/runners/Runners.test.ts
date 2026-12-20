/**
 * The runners' start and message against an in-memory OpenCode that fails
 * on request: a start that fails or is interrupted after the session exists
 * gives it up (archived, key stripped), so the retry makes a new, prompted
 * one instead of finding the old one unprompted; and a message key counts as
 * sent only once its prompt has landed, however calls with it overlap.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { RunSession } from "@upkeep/api/channel";
import { SessionId } from "@upkeep/api/ids";
import { FakeOpenCode } from "@upkeep/opencode-client/testing";
import { Effect, Exit, Layer, ManagedRuntime, Option, Schema } from "effect";
import { SessionRunner } from "../../runtime/Ports.ts";
import { layer as runnersLayer } from "./Runners.ts";
import { layer, newRecording } from "./testing.ts";
import { markingOf } from "./meta.ts";

const promptRoute = "POST api/session/:id/prompt";

const decodeRun = Schema.decodeUnknownSync(RunSession);
const decodeSession = Schema.decodeUnknownSync(SessionId);

const run = (key: string) =>
  decodeRun({
    key,
    spec: {
      title: `Session ${key}`,
      role: "builder",
      why: "test",
      prompt: `go ${key}`,
    },
    profile: "p/m#high",
  });

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (condition: () => boolean) => {
  for (let waited = 0; waited < 2_000 && !condition(); waited += 10)
    await delay(10);
};

let root = "";
let fake = new FakeOpenCode();

const open = (options: Parameters<typeof layer>[3] = {}) =>
  ManagedRuntime.make(
    runnersLayer.pipe(
      Layer.provideMerge(layer(fake, root, newRecording(), options)),
    ),
  );

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/runners-test-`);
  fake = new FakeOpenCode();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const keyed = (key: string) =>
  [...fake.sessions.values()].filter((session) =>
    Option.exists(
      markingOf(session.metadata),
      (marking) => marking.key === key,
    ),
  );

test("a start whose prompt fails gives the session up, and the retry makes a prompted one", async () => {
  const runtime = open();

  fake.failNext(promptRoute);

  const failed = await runtime.runPromiseExit(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  expect(Exit.isFailure(failed)).toBe(true);
  expect(fake.sessions.size).toBe(1);
  expect(keyed("k")).toHaveLength(0);
  expect([...fake.sessions.values()].every((each) => each.archived)).toBe(true);

  const retried = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  expect(retried.state).toBe("starting");
  expect(fake.prompts).toHaveLength(1);
  expect(fake.prompts[0]?.session).toBe(retried.id);
  expect(keyed("k")).toHaveLength(1);

  await runtime.dispose();
});

test("a start interrupted before its prompt lands gives the session up", async () => {
  const runtime = open();
  let release = () => {};

  fake.promptGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const fiber = runtime.runFork(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  await until(() => fake.count(promptRoute) > 0);

  fiber.interruptUnsafe();
  await until(() => [...fake.sessions.values()].every((each) => each.archived));

  expect(keyed("k")).toHaveLength(0);
  expect([...fake.sessions.values()].every((each) => each.archived)).toBe(true);

  fake.promptGate = undefined;
  release();

  const retried = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  expect(fake.prompts).toHaveLength(1);
  expect(fake.prompts[0]?.session).toBe(retried.id);
  expect(keyed("k")).toHaveLength(1);

  await runtime.dispose();
});

test("a start that finished is found again after the runners restart, not remade", async () => {
  const first = open();

  const made = await first.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  await first.dispose();

  const second = open();

  const again = await second.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  expect(again.id).toBe(made.id);
  expect(fake.sessions.size).toBe(1);

  await second.dispose();
});

test("Herdr is advertised only when hc is there, attach is set and the tools allow it", async () => {
  mkdirSync(`${root}/bin`);
  writeFileSync(`${root}/bin/hc`, "");

  const listed = async (tools: ReadonlyArray<string> | undefined) => {
    const runtime = open({
      path: `${root}/bin`,
      file: {
        runners: { herdr: { attach: "attach {session}" } },
        ...(tools !== undefined && { tools }),
      },
    });

    const runners = await runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) => runner.runners()),
    );

    await runtime.dispose();

    return runners;
  };

  expect(await listed(undefined)).toEqual(["headless", "herdr"]);
  expect(await listed(["hc"])).toEqual(["headless", "herdr"]);
  expect(await listed([])).toEqual(["headless"]);
  expect(await listed(["opencode"])).toEqual(["headless"]);
});

test("a message key isn't spent by a failed prompt, so the retry sends it", async () => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const send = Effect.flatMap(SessionRunner, (runner) =>
    runner.message({
      key: "m",
      session: decodeSession(started.id),
      message: "hello",
    }),
  );

  fake.failNext(promptRoute);

  expect(Exit.isFailure(await runtime.runPromiseExit(send))).toBe(true);

  await runtime.runPromise(send);
  await runtime.runPromise(send);

  expect(fake.prompts.filter((prompt) => prompt.text === "hello")).toHaveLength(
    1,
  );

  await runtime.dispose();
});

test("overlapping messages with one key send it once", async () => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const send = Effect.flatMap(SessionRunner, (runner) =>
    runner.message({
      key: "m",
      session: decodeSession(started.id),
      message: "hello",
    }),
  );

  const exits = await Promise.all([
    runtime.runPromiseExit(send),
    runtime.runPromiseExit(send),
    runtime.runPromiseExit(send),
  ]);

  expect(exits.every(Exit.isSuccess)).toBe(true);
  expect(fake.prompts.filter((prompt) => prompt.text === "hello")).toHaveLength(
    1,
  );

  await runtime.dispose();
});

test("a steered message interrupts the turn before it prompts, and a queued one doesn't", async () => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const id = decodeSession(started.id);

  const send = (key: string, steer: boolean) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) =>
        runner.message({
          key,
          session: id,
          message: key,
          ...(steer && { steer: true }),
        }),
      ),
    );

  fake.trail.length = 0;

  await send("queued", false);
  await send("steered", true);

  expect(fake.trail).toEqual([
    `prompt ${started.id}`,
    `interrupt ${started.id}`,
    `prompt ${started.id}`,
  ]);

  await runtime.dispose();
});

test("attachments go to OpenCode as the prompt's files", async () => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.message({
        key: "m",
        session: decodeSession(started.id),
        message: "",
        attachments: [{ name: "notes.txt", mime: "text/plain", data: "aGk=" }],
      }),
    ),
  );

  expect(fake.prompts.at(-1)?.files).toEqual([
    { uri: "data:text/plain;base64,aGk=", name: "notes.txt" },
  ]);

  await runtime.dispose();
});

test("an interrupt stops the turn and leaves the session open", async () => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  fake.trail.length = 0;

  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.interrupt({ session: decodeSession(started.id) }),
    ),
  );

  expect(fake.trail).toEqual([`interrupt ${started.id}`]);
  expect([...fake.sessions.values()].some((each) => each.archived)).toBe(false);

  await runtime.dispose();
});
