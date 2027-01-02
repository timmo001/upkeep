/**
 * The runners' start and message against an in-memory OpenCode that fails
 * on request: a start that fails or is interrupted after the session exists
 * gives it up (archived, key stripped), so the retry makes a new, prompted
 * one instead of finding the old one unprompted; and a message key counts as
 * sent only once its prompt has landed, however calls with it overlap.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { RunSession } from "@upkeep/api/channel";
import { RunId, SessionId } from "@upkeep/api/ids";
import { FakeOpenCode } from "@upkeep/opencode-client/testing";
import {
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { SessionRunner } from "../../runtime/Ports.ts";
import { Attachments } from "./Attachments.ts";
import { scratchPath } from "./Headless.ts";
import { layer as runnersLayer } from "./Runners.ts";
import { layer, newRecording } from "./testing.ts";
import { markingOf } from "./meta.ts";
import { shellLock } from "./posting.ts";

const promptRoute = "POST api/session/:id/prompt";

const decodeRun = Schema.decodeUnknownSync(RunSession);
const decodeSession = Schema.decodeUnknownSync(SessionId);
const decodeRunId = Schema.decodeUnknownSync(RunId);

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

test("a run's session is made with no GitHub writes, and fails where its shell stays locked", async () => {
  const runtime = open();
  const input = run("k");

  const start = Effect.flatMap(SessionRunner, (runner) =>
    runner.start({ ...input, spec: { ...input.spec, run: decodeRunId("r1") } }),
  );

  fake.liftsShellLock = false;

  const failed = await runtime.runPromiseExit(start);

  expect(JSON.stringify(failed)).toContain("left the run without a shell");
  expect([...fake.sessions.values()].every((each) => each.archived)).toBe(true);

  fake.liftsShellLock = true;
  fake.liftsCoverLock = false;

  const older = await runtime.runPromiseExit(start);

  expect(JSON.stringify(older)).toContain("didn't keep the project's OpenCode");
  expect([...fake.sessions.values()].every((each) => each.archived)).toBe(true);

  fake.liftsCoverLock = true;

  const made = await runtime.runPromise(start);
  const rules = fake.sessions.get(made.id)?.rules ?? [];

  expect(rules).toContainEqual({
    action: "gh.write *",
    resource: "*",
    effect: "deny",
  });
  expect(rules).not.toContainEqual(shellLock);

  await runtime.dispose();
});

test("a chat's new scratch folder starts as an empty repository with snapshots off, not a run's or one that was there", async () => {
  const runtime = open();

  const started = (input: RunSession) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) => runner.start(input)),
    );

  const had = await runtime.runPromise(scratchPath("had"));

  mkdirSync(had, { recursive: true });
  writeFileSync(`${had}/notes.md`, "kept\n");

  const chat = await started(run("new"));
  const input = run("run");

  const ofRun = await started({
    ...input,
    spec: { ...input.spec, run: decodeRunId("r1") },
  });

  const there = await started(run("had"));

  expect(readdirSync(chat.directory).sort()).toEqual([".git", "opencode.json"]);
  expect(
    JSON.parse(readFileSync(`${chat.directory}/opencode.json`, "utf8")),
  ).toEqual({ snapshots: false });
  // What git's own template, or the user's, would have put there
  expect(existsSync(`${chat.directory}/.git/hooks`)).toBe(false);
  expect(readdirSync(ofRun.directory)).toEqual([]);
  expect(there.directory).toBe(had);
  expect(readdirSync(had)).toEqual(["notes.md"]);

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

test("a slow start holds up a retry of itself, which finds its session, and no other start", async () => {
  const runtime = open();
  let release = () => {};

  const start = (key: string) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) => runner.start(run(key))),
    );

  fake.promptGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const slow = start("k");

  await until(() => fake.count(promptRoute) > 0);
  fake.promptGate = undefined;

  const retried = start("k");
  const other = await start("other");

  expect(other.title).toBe("Session other");
  expect(keyed("k")).toHaveLength(1);

  release();

  expect((await retried).id).toBe((await slow).id);
  expect(fake.sessions.size).toBe(2);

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

test("a cold folder is read until it settles, denied skills are left out, and a command says which message it made", async () => {
  const runtime = open();

  fake.lists = {
    commands: [{ name: "review", expands: "Review the changes." }],
    skills: [
      { id: "testing", name: "testing" },
      { id: "home-network", name: "home-network" },
    ],
    agents: [
      {
        id: "build",
        mode: "primary",
        permissions: [{ action: "skill", resource: "home-*", effect: "deny" }],
      },
    ],
    references: [],
  };
  fake.cold = 2;

  const made = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const listing = runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.catalog({ session: made.id }),
    ),
  );

  for (let wait = 0; wait < 4; wait++) {
    await delay(20);
    await runtime.runPromise(TestClock.adjust("500 millis"));
  }

  const found = await listing;

  expect(found.commands).toEqual([{ name: "review" }]);
  expect(found.skills.map((skill) => skill.id)).toEqual(["testing"]);

  const command = (key: string) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) =>
        runner.command({
          key,
          session: made.id,
          name: "review",
          text: "abc",
          skills: ["testing"],
        }),
      ),
    );

  const ran = await command("c-1");

  expect(await command("c-1")).toEqual(ran);
  expect(fake.commands).toHaveLength(1);
  expect(
    fake.sessions.get(made.id)?.messages.find((each) => each.id === ran.message)
      ?.text,
  ).toBe("Review the changes.\n\nabc");

  // A busy session's inbox holds it until the agent takes it
  fake.holding = true;

  const waiting = await command("c-2");

  expect(fake.sessions.get(made.id)?.inbox.map((each) => each.id)).toEqual([
    waiting.message ?? "",
  ]);

  // An unknown command is OpenCode's refusal, not a session that has gone
  const refused = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      Effect.flip(
        runner.command({
          key: "c-3",
          session: made.id,
          name: "nope",
          text: "",
        }),
      ),
    ),
  );

  expect(refused.message).toBe(
    "OpenCode refused (404): Command not found: nope",
  );

  // Refused, so it didn't run and its key may be used again
  await command("c-3");

  expect(fake.commands).toHaveLength(3);

  // Nothing pasted in may start a shell line, with or without quotes or spaces
  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.command({
        key: "c-4",
        session: made.id,
        name: "review",
        text: "!`a` !'`b`' !\"'`c`\" !!`d` ! `e` if (!x) wow!",
      }),
    ),
  );

  expect(fake.commands.at(-1)?.text).toBe(
    "!\u200B`a` !\u200B'\u200B`b`' !\u200B\"'\u200B`c`\" !!\u200B`d` !\u200B \u200B`e` if (!x) wow!\u200B",
  );

  const unsure =
    "It isn't known whether /review ran, because OpenCode didn't answer. Check the session before you type it again.";

  const failure = (key: string) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) =>
        Effect.flip(
          runner.command({
            key,
            session: made.id,
            name: "review",
            text: "",
          }),
        ),
      ),
    );

  // A dropped connection may have run it, so neither the client nor the same key sends it again
  fake.losing = "/command";

  expect((await failure("c-5")).message).toBe(unsure);
  expect((await failure("c-5")).message).toBe(unsure);
  expect(fake.commands).toHaveLength(5);

  // It ran even though its message can't be read, so the same key sends nothing
  fake.afterCommand = () => fake.failNext("GET api/session/:id/inbox");

  expect(await command("c-6")).toEqual({});
  expect(await command("c-6")).toEqual({});
  expect(fake.commands).toHaveLength(6);

  await runtime.dispose();
});

test("the catalogue says which commands take their arguments by position", async () => {
  mkdirSync(`${root}/config/commands/pr`, { recursive: true });
  writeFileSync(
    `${root}/config/commands/pr/check.md`,
    "---\ndescription: Check it\n---\nCheck pull request $1",
  );
  writeFileSync(
    `${root}/config/commands/whole.md`,
    "---\ndescription: Costs $1\n---\nLook at $ARGUMENTS",
  );
  // A later entry overrides an earlier one
  writeFileSync(`${root}/config/commands/again.md`, "Again, all of it");

  const runtime = open();

  fake.lists = {
    commands: [
      { name: "pr/check" },
      { name: "whole" },
      { name: "again" },
      { name: "inline" },
    ],
    skills: [{ id: "testing", name: "testing" }],
    agents: [],
    references: [],
    config: [
      {
        type: "document",
        info: {
          commands: {
            again: { template: "$1" },
            inline: { template: "Compare $1 with $2" },
          },
        },
      },
      { type: "directory", path: `${root}/config` },
    ],
  };

  const found = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.catalog({})),
  );

  expect(
    found.commands
      .filter((command) => command.positional === true)
      .map((command) => command.name),
  ).toEqual(["pr/check", "inline"]);

  await runtime.dispose();
});

test("a command is run again without a picture OpenCode can't read, and any other refusal stands", async () => {
  const runtime = open({
    attachments: Layer.succeed(
      Attachments,
      Attachments.of({
        prompt: (text) =>
          Effect.succeed({
            text,
            files: [{ uri: "file:///tmp/bad.png", name: "bad.png" }],
          }),
      }),
    ),
  });

  fake.lists = {
    commands: [
      { name: "look", expands: "Look." },
      { name: "broken", fails: "Shell interpolation failed for bad.png" },
    ],
    skills: [],
    agents: [],
    references: [],
  };
  fake.unreadable.add("bad.png");

  const made = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const command = (key: string, name: string) =>
    Effect.flatMap(SessionRunner, (runner) =>
      runner.command({
        key,
        session: made.id,
        name,
        text: "this",
        files: [],
      }),
    );

  const ran = await runtime.runPromise(command("c-1", "look"));

  const refused = await runtime.runPromise(
    Effect.flip(command("c-2", "broken")),
  );

  // One run refused over the picture and one without it; the other refusal once
  expect(fake.commands.map((each) => each.name)).toEqual([
    "look",
    "look",
    "broken",
  ]);
  expect(
    fake.sessions
      .get(made.id)
      ?.messages.filter((each) => each.text === "Look.\n\nthis")
      .map((each) => each.id),
  ).toEqual([ran.message ?? ""]);
  expect(refused.message).toBe(
    "OpenCode refused (500): Shell interpolation failed for bad.png",
  );

  await runtime.dispose();
});

test("a message keyed as a message id is that message, with its skills", async () => {
  const runtime = open();

  const made = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.message({
        key: "msg_0123",
        session: made.id,
        message: "go on",
        skills: ["testing"],
      }),
    ),
  );

  expect(fake.prompts.at(-1)?.skills).toEqual(["testing"]);
  expect(fake.sessions.get(made.id)?.messages.at(-1)?.id).toBe("msg_0123");

  await runtime.dispose();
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

test("a prompt OpenCode doesn't answer holds up only its own session, and ends at its limit", async () => {
  const runtime = open();

  const start = (key: string) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) => runner.start(run(key))),
    );

  const one = await start("one");
  const other = await start("other");

  const send = (session: string, key: string) =>
    Effect.flatMap(SessionRunner, (runner) =>
      runner.message({ key, session: decodeSession(session), message: key }),
    );

  const started = fake.count(promptRoute);

  fake.promptGate = new Promise<void>(() => {});

  const hung = runtime.runPromiseExit(send(one.id, "stuck"));

  await until(() => fake.count(promptRoute) > started);
  fake.promptGate = undefined;

  await runtime.runPromise(send(other.id, "through"));

  await runtime.runPromise(TestClock.adjust("60 seconds"));
  expect(Exit.isFailure(await hung)).toBe(true);

  await runtime.runPromise(send(one.id, "next"));
  expect(fake.prompts.slice(started).map((prompt) => prompt.text)).toEqual([
    "through",
    "next",
  ]);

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

  await runtime.dispose();
});

test("a stuck script is stopped and told why only while it's the one running, with nothing asked", async () => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const stop = (script: string, again = false) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) =>
        runner.stopScript({
          session: decodeSession(started.id),
          script,
          seen: "5,000 calls",
          again,
          message: "Stopped a script that was stuck",
        }),
      ),
    );

  const ended = fake.tool(started.id, "execute", "completed");
  const running = fake.tool(started.id, "execute", "running");

  fake.ask(started.id);
  fake.trail.length = 0;

  const left = [await stop(`${running}:0`), await stop(`${ended}:0`)];

  const held = fake.sessions.get(started.id);

  if (held === undefined) throw new Error("The fake lost the session");

  held.permissions.length = 0;
  left.push(await stop(`${ended}:0`));

  expect(left).toEqual([false, false, false]);
  expect(fake.trail).toEqual([]);
  expect(await stop(`${running}:0`)).toBe(true);
  expect(fake.trail).toEqual([
    `interrupt ${started.id}`,
    `handoff ${started.id}`,
  ]);

  const waiting = () => held.inbox;

  const reader = (before?: string) =>
    runtime.runPromise(
      Effect.flatMap(SessionRunner, (runner) =>
        runner.transcript({
          session: decodeSession(started.id),
          limit: 10,
          ...(before !== undefined && { before }),
        }),
      ),
    );

  // The first time it's woken with the reason, which is never the person's
  expect(fake.handoffs.at(-1)?.resume).toBe(true);
  expect((await reader()).messages[0]).toMatchObject({
    role: "system",
    text: "Stopped a script that was stuck",
  });

  // The second time nothing wakes it, and the line shows while it waits
  const second = fake.tool(started.id, "execute", "running");

  expect(await stop(`${second}:0`, true)).toBe(true);
  expect(fake.handoffs.at(-1)?.resume).toBe(false);
  expect(waiting()).toHaveLength(1);
  expect((await reader()).messages[0]).toMatchObject({
    id: waiting()[0]?.id,
    role: "system",
  });

  // With a message of the person's queued behind the script, it reads both
  const third = fake.tool(started.id, "execute", "running");

  waiting().push({ id: "msg_queued", type: "user" });

  expect(await stop(`${third}:0`, true)).toBe(true);
  expect(fake.handoffs.at(-1)?.resume).toBe(true);

  // A subagent's parent is told in words, and woken
  const parent = fake.seed({ title: "Parent", directory: root, metadata: {} });
  const fourth = fake.tool(started.id, "execute", "running");

  waiting().length = 0;
  held.busy = false;

  let told = false;

  const stopping = runtime
    .runPromise(
      Effect.flatMap(SessionRunner, (runner) =>
        runner.stopScript({
          session: decodeSession(started.id),
          script: `${fourth}:0`,
          seen: "5,000 calls",
          again: false,
          message: "Stopped a script that was stuck",
          parent: {
            session: decodeSession(parent.id),
            message: "Stopped a script that was stuck in your subagent",
          },
        }),
      ),
    )
    .finally(() => {
      told = true;
    });

  // The pause for OpenCode to tell the parent runs on the test's clock
  while (!told) {
    await runtime.runPromise(TestClock.adjust("1 second"));
    await Bun.sleep(5);
  }

  await stopping;

  expect(fake.handoffs.slice(-2)).toEqual([
    {
      session: started.id,
      text: "Stopped a script that was stuck",
      resume: true,
    },
    {
      session: parent.id,
      text: "Stopped a script that was stuck in your subagent",
      resume: true,
    },
  ]);

  await runtime.dispose();
});

test("a rename of a session Upkeep started changes its title and its marking's, and keeps the rest of its metadata", async () => {
  const runtime = open();

  const own = fake.seed({
    title: "Old",
    directory: root,
    metadata: {
      upkeepMoved: "elsewhere",
      upkeep: { key: "k", role: "builder", title: "Old", why: "test" },
    },
  });

  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.rename({ session: decodeSession(own.id), title: "Mine now" }),
    ),
  );

  const after = fake.sessions.get(own.id);

  expect(after?.title).toBe("Mine now");
  expect(after?.metadata).toEqual({
    upkeepMoved: "elsewhere",
    upkeep: { key: "k", role: "builder", title: "Mine now", why: "test" },
  });

  await runtime.dispose();
});

test("a rename of a session Upkeep didn't start changes only its title, and one OpenCode lost is NotRunningHere", async () => {
  const runtime = open();

  const plain = fake.seed({
    title: "Plain",
    directory: root,
    metadata: { other: 1 },
  });

  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.rename({ session: decodeSession(plain.id), title: "Mine now" }),
    ),
  );

  expect(fake.sessions.get(plain.id)?.title).toBe("Mine now");
  expect(fake.sessions.get(plain.id)?.metadata).toEqual({ other: 1 });

  const lost = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.rename({ session: decodeSession("ses_gone"), title: "x" }),
    ).pipe(Effect.flip),
  );

  expect(lost._tag).toBe("NotRunningHere");

  await runtime.dispose();
});

test("the models are what OpenCode serves, ordered from this machine's saved picker state, and a switch reaches OpenCode for the session", async () => {
  const runtime = open();

  fake.models = [
    { providerID: "a", modelID: "plain", name: "Plain", enabled: true },
    {
      providerID: "a",
      modelID: "starred",
      name: "Starred",
      enabled: true,
      variants: ["low", "high"],
    },
    { providerID: "a", modelID: "off", enabled: false },
  ];

  fake.providers = [{ id: "a", name: "Provider A" }];

  mkdirSync(`${root}/state/opencode`, { recursive: true });

  writeFileSync(
    `${root}/state/opencode/model.json`,
    JSON.stringify({
      favorite: [{ providerID: "a", modelID: "starred" }],
      variant: { "a/starred": "high" },
    }),
  );

  const listed = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.models()),
  );

  expect(listed.map((each) => each.id)).toEqual(["starred", "plain"]);
  expect(listed[0]).toMatchObject({
    favorite: true,
    preferredVariant: "high",
    providerName: "Provider A",
  });

  const own = fake.seed({ title: "Mine", directory: root, metadata: {} });

  await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.setModel({
        session: decodeSession(own.id),
        model: { providerID: "a", id: "starred", variant: "high" },
      }),
    ),
  );

  expect(fake.switches).toEqual([
    {
      session: own.id,
      model: { providerID: "a", id: "starred", variant: "high" },
    },
  ]);

  const lost = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.setModel({
        session: decodeSession("ses_gone"),
        model: { providerID: "a", id: "plain" },
      }),
    ).pipe(Effect.flip),
  );

  expect(lost._tag).toBe("NotRunningHere");

  await runtime.dispose();
});

/** Follows a session, live or not, and returns what arrived. */
const followed = async (live: boolean) => {
  const runtime = open();

  const started = await runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) => runner.start(run("k"))),
  );

  const seen: Array<{ id: string; text: string }> = [];

  runtime.runFork(
    Effect.flatMap(SessionRunner, (runner) =>
      runner
        .follow({
          session: decodeSession(started.id),
          ...(live && { live: true }),
        })
        .pipe(
          Stream.runForEach((message) =>
            Effect.sync(() =>
              seen.push({ id: message.id, text: message.text }),
            ),
          ),
        ),
    ),
  );

  await until(() => fake.subscribers() >= (live ? 2 : 1));

  return { runtime, session: started.id, seen };
};

const text = (
  session: string,
  type: string,
  data: { readonly delta?: string; readonly text?: string },
) =>
  fake.emit(session, `session.text.${type}`, {
    assistantMessageID: "msg_a",
    ordinal: 0,
    ...data,
  });

/** Lets the follower take what was emitted, then moves its clock past a rewrite window. */
const flush = async (runtime: ReturnType<typeof open>) => {
  await delay(50);
  await runtime.runPromise(TestClock.adjust("250 millis"));
};

test("a live follower sends a reply as it is written, under its message id, and the complete message after", async () => {
  const { runtime, session, seen } = await followed(true);

  text(session, "started", {});
  text(session, "delta", { delta: "Hel" });
  text(session, "delta", { delta: "lo" });
  await flush(runtime);
  await until(() => seen.length >= 1);

  text(session, "delta", { delta: " there" });
  await flush(runtime);
  await until(() => seen.length >= 2);

  text(session, "ended", { text: "Hello there!" });
  await flush(runtime);
  await until(() => seen.length >= 3);

  expect(seen.map((each) => each.id)).toEqual(["msg_a", "msg_a", "msg_a"]);
  expect(seen.map((each) => each.text)).toEqual([
    "Hello",
    "Hello there",
    "Hello there!",
  ]);

  fake.write(session, "assistant", "Hello there!");
  await until(() => seen.length >= 4);

  expect(seen.at(-1)?.text).toBe("Hello there!");
  expect(seen.at(-1)?.id).not.toBe("msg_a");

  await runtime.dispose();
});

test("a follower that isn't live never asks for a delta, and sees a message once it lands", async () => {
  const { runtime, session, seen } = await followed(false);

  text(session, "started", {});
  text(session, "delta", { delta: "Hel" });
  await delay(400);

  expect(seen).toEqual([]);

  fake.write(session, "assistant", "Hello");
  await until(() => seen.length >= 1);

  expect(seen.map((each) => each.text)).toEqual(["Hello"]);
  expect(
    fake.watched.flat().filter((type) => type.startsWith("session.text.")),
  ).toEqual(["session.text.ended"]);

  await runtime.dispose();
});

const startIn = (
  runtime: ReturnType<typeof open>,
  key: string,
  directory: string,
) => {
  const input = run(key);

  return runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.start(decodeRun({ ...input, spec: { ...input.spec, directory } })),
    ),
  );
};

const stop = (runtime: ReturnType<typeof open>, session: string) =>
  runtime.runPromise(
    Effect.flatMap(SessionRunner, (runner) =>
      runner.stop({ session: decodeSession(session) }),
    ),
  );

test("ending a session unloads its folder only once no open session is in it", async () => {
  const runtime = open();
  const first = await startIn(runtime, "a", root);
  const second = await startIn(runtime, "b", root);
  const looked = () => fake.calls.get("GET api/session/:id") ?? 0;

  fake.loaded.add(root);

  const before = looked();

  await stop(runtime, first.id);
  await until(() => looked() > before);
  await delay(50);

  expect(fake.loaded.has(root)).toBe(true);

  await stop(runtime, second.id);
  await until(() => !fake.loaded.has(root));

  expect(fake.loaded.has(root)).toBe(false);

  await runtime.dispose();
});

test("the sweep at start leaves a folder only the user's sessions use, and unloads what ended sessions left", async () => {
  const metadata = { upkeep: { key: "k" } };
  const theirs = fake.seed({ title: "Mine", directory: "/a", metadata: {} });
  const shared = fake.seed({ title: "Mine", directory: "/b", metadata: {} });
  const beside = fake.seed({ title: "Ours", directory: "/b", metadata });
  const ended = fake.seed({ title: "Ours", directory: "/c", metadata });

  fake.seed({ title: "Sub", directory: "/c", metadata, parentID: ended.id });
  theirs.archived = true;
  beside.archived = true;
  ended.archived = true;

  for (const directory of ["/a", "/b", "/c"]) fake.loaded.add(directory);

  const runtime = open();

  await runtime.runPromise(SessionRunner);
  await until(() => !fake.loaded.has("/c"));

  expect([...fake.loaded]).toEqual(["/a", "/b"]);
  expect(shared.archived).toBe(false);

  await runtime.dispose();
});

test("a location endpoint that fails or hangs doesn't stop a session ending", async () => {
  const runtime = open();
  const first = await startIn(runtime, "a", root);
  const second = await startIn(runtime, "b", root);

  fake.failNext("GET api/debug/:id");
  await stop(runtime, first.id);
  fake.hung = true;
  await stop(runtime, second.id);

  expect([...fake.sessions.values()].map((each) => each.archived)).toEqual([
    true,
    true,
  ]);

  await runtime.dispose();
});

/** A run's step: every try of it has a key of its own. */
const step = (key: string, title = "Step", why = "test") => {
  const input = run(key);
  const spec = { ...input.spec, title, why, directory: root };

  return { ...input, spec: { ...spec, run: decodeRunId("r1") } };
};

const startStep = (input: ReturnType<typeof run>) =>
  Effect.flatMap(SessionRunner, (runner) => runner.start(input));

/** OpenCode stops once the agent is prompted, before the start returns. */
const cut = async (runtime: ReturnType<typeof open>) => {
  let release = () => {};

  fake.promptGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const exit = runtime.runPromiseExit(startStep(step("first")));

  await until(() => fake.count(promptRoute) > 0);
  fake.down();
  fake.promptGate = undefined;
  release();

  expect(Exit.isFailure(await exit)).toBe(true);
};

const unfinished = (session: { readonly metadata: unknown }) =>
  JSON.stringify(session.metadata).includes('"unfinished"');

test("a run's start cut short makes no second agent: its retry carries the first on", async () => {
  const runtime = open();

  await cut(runtime);

  // Away isn't gone
  const away = await runtime.runPromiseExit(startStep(step("second")));

  expect(Exit.isFailure(away)).toBe(true);
  expect(fake.sessions.size).toBe(1);

  fake.back();

  // The step's `why` may have changed by then
  const retried = await runtime.runPromise(
    startStep(step("third", "Step", "1 more")),
  );

  const session = fake.sessions.get(retried.id);

  expect(fake.sessions.size).toBe(1);
  expect(fake.prompts).toHaveLength(1);
  expect(session?.archived).toBeFalsy();
  expect(keyed("third")).toHaveLength(1);
  expect(session !== undefined && unfinished(session)).toBe(false);

  // Done with, so the step's next conversation is a new one
  const next = await runtime.runPromise(startStep(step("fourth")));

  expect(next.id).not.toBe(retried.id);

  await runtime.dispose();
});

test("a start whose last step lands unanswered as OpenCode stops is carried on by its retry", async () => {
  const runtime = open();

  fake.stoppingAfter = "PATCH";

  const failed = await runtime.runPromiseExit(startStep(step("first")));

  expect(Exit.isFailure(failed)).toBe(true);
  expect([...fake.sessions.values()].some(unfinished)).toBe(false);

  fake.back();

  const retried = await runtime.runPromise(startStep(step("second")));

  expect(fake.sessions.size).toBe(1);
  expect(fake.prompts).toHaveLength(1);
  expect(keyed("second")).toHaveLength(1);

  const next = await runtime.runPromise(startStep(step("third")));

  expect(next.id).not.toBe(retried.id);

  await runtime.dispose();
});

/** A run's step that names no folder. */
const unplaced = (key: string) => {
  const input = step(key);
  const { directory: _, ...spec } = input.spec;

  return { ...input, spec };
};

test.each([
  ["another step of the run", step("second", "Other step")],
  ["a step that names no folder", unplaced("second")],
])("%s doesn't take a start cut short", async (_, other) => {
  const runtime = open();

  await cut(runtime);
  fake.back();

  await runtime.runPromise(startStep(other));

  expect(fake.sessions.size).toBe(2);

  await runtime.dispose();
});

test.each([
  ["its own key", "first"],
  ["a new key", "second"],
])(
  "a start cut short is carried on by a worker restarted since, asked again under %s",
  async (_, key) => {
    const first = open();

    await cut(first);
    await first.dispose();
    fake.back();

    const second = open();

    await second.runPromise(startStep(step(key)));

    expect(fake.sessions.size).toBe(1);
    expect(fake.prompts).toHaveLength(1);
    expect([...fake.sessions.values()].some(unfinished)).toBe(false);

    await second.dispose();
  },
);

test("a session made and never prompted is prompted by the retry", async () => {
  const runtime = open();

  fake.failNext(promptRoute);
  fake.failNext("PATCH api/session/:id");

  const failed = await runtime.runPromiseExit(startStep(step("first")));

  expect(Exit.isFailure(failed)).toBe(true);
  expect(fake.prompts).toHaveLength(0);

  const retried = await runtime.runPromise(startStep(step("second")));

  expect(fake.sessions.size).toBe(1);
  expect(fake.prompts.map((each) => each.session)).toEqual([retried.id]);

  await runtime.dispose();
});
