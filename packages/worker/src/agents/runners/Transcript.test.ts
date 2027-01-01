/**
 * How OpenCode's messages read as transcript messages, and what a follow
 * sends: a user message that carried files names them, so a send of only
 * files isn't an empty bubble, and a follower ends up holding each message
 * as it stands, whatever was being written when it opened.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  Option,
  Schema,
  Stream,
} from "effect";
import { RequestFileId } from "@upkeep/api/files";
import { SessionId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { OpenCode } from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  FakeOpenCode,
  layerClient,
  layerPlatform,
  register,
} from "@upkeep/opencode-client/testing";
import { withFiles } from "./Attachments.ts";
import { follow, one, read, toTranscript } from "./Transcript.ts";

const user = (
  text: string | undefined,
  files: ReadonlyArray<{ name: string }>,
) =>
  toTranscript({
    id: "msg_1",
    type: "user",
    time: { created: 1_700_000_000_000 },
    ...(text !== undefined && { text }),
    files,
  });

test("a user message's files are named under its text, or alone", () => {
  const both = user("look", [{ name: "a.png" }, { name: "notes.txt" }]);
  const only = user(undefined, [{ name: "a.png" }]);
  const none = user("hi", []);

  expect(Option.map(both, (shown) => shown.text)).toEqual(
    Option.some("look\n\nAttached: `a.png`, `notes.txt`"),
  );
  expect(Option.map(only, (shown) => shown.text)).toEqual(
    Option.some("Attached: `a.png`"),
  );
  expect(Option.map(none, (shown) => shown.text)).toEqual(Option.some("hi"));
});

test("a user message keeps its skills' names, with words or alone, and none of their text", () => {
  const skill = { id: "porch-check", name: "porch-check" };
  const recorded = { ...skill, text: "<skill_content>" };

  const sent = (text: string) =>
    Option.map(
      toTranscript({
        id: "msg_1",
        type: "user",
        time: { created: 1_700_000_000_000 },
        text,
        skills: [recorded],
      }),
      (shown) => [shown.text, shown.skills],
    );

  expect(sent("Why is the porch light on?")).toEqual(
    Option.some(["Why is the porch light on?", [skill]]),
  );
  expect(sent("")).toEqual(Option.some(["", [skill]]));
});

const pasted = {
  name: "clipboard",
  mime: "image/png",
  data: "iVBORw0KGgo=",
  mention: { start: 0, end: 9, text: "[Image 1]" },
};

test("an image with its bytes is carried as a part, with where its mention stands, and isn't named under the text", () => {
  const shown = toTranscript({
    id: "msg_3",
    type: "user",
    time: { created: 1_700_000_000_000 },
    text: "[Image 1] what is this",
    files: [pasted, { name: "notes.txt", mime: "text/plain" }],
  });

  expect(Option.map(shown, (each) => each.text)).toEqual(
    Option.some("[Image 1] what is this\n\nAttached: `notes.txt`"),
  );
  expect(Option.map(shown, (each) => each.parts)).toEqual(
    Option.some([
      {
        type: "image",
        mime: "image/png",
        name: "clipboard",
        data: "iVBORw0KGgo=",
        mention: { start: 0, end: 9 },
      },
    ]),
  );
});

test("an image without its bytes, too big to send, or whose mention doesn't match the text stays a chip or loses only the mention", () => {
  const sent = (
    file: NonNullable<Wire.MessageInfo["files"]>[number],
    text = "[Image 1] hi",
  ) =>
    toTranscript({
      id: "msg_4",
      type: "user",
      time: { created: 1_700_000_000_000 },
      text,
      files: [file],
    });

  const bare = sent({ name: "clipboard", mime: "image/png" });
  const huge = sent({ ...pasted, data: "A".repeat(1_500_001) });
  const moved = sent(pasted, "hello [Image 1]");

  expect(Option.map(bare, (each) => each.parts)).toEqual(
    Option.some(undefined),
  );
  expect(Option.map(bare, (each) => each.text)).toEqual(
    Option.some("[Image 1] hi\n\nAttached: `clipboard`"),
  );
  expect(Option.map(huge, (each) => each.parts)).toEqual(
    Option.some(undefined),
  );
  expect(
    Option.map(moved, (each) => JSON.stringify(each.parts)).pipe(
      Option.getOrElse(() => ""),
    ),
  ).not.toContain("mention");
});

const assistant = (...parts: ReadonlyArray<Schema.Json>) =>
  toTranscript({
    id: "msg_2",
    type: "assistant",
    time: { created: 1_700_000_000_000 },
    content: parts,
  });

const subagent = (sessionID: string) => ({
  type: "tool",
  name: "subagent",
  id: `tool_${sessionID}`,
  state: {
    status: "running",
    input: { agent: "explore", description: "look", prompt: "p" },
    metadata: { sessionID, status: "running" },
  },
});

test("an assistant message lists the sessions its subagent calls started, each once, and only those", () => {
  const found = assistant(
    { type: "text", text: "on it" },
    subagent("ses_aaaa"),
    subagent("ses_bbbb"),
    subagent("ses_aaaa"),
    { type: "tool", name: "shell", id: "t", state: { status: "completed" } },
  );

  expect(Option.getOrUndefined(found)?.children?.map((id) => `${id}`)).toEqual([
    "ses_aaaa",
    "ses_bbbb",
  ]);

  const none = assistant({
    type: "tool",
    name: "shell",
    id: "t",
    state: { status: "completed" },
  });

  expect(Option.getOrUndefined(none)?.children).toBeUndefined();
});

test("files listed inside a command's expanded message are chips, whatever its template did with them", () => {
  const id = "file_01J00000000000000000000000";
  const path = `/home/a user/.cache/upkeep/attachments/${id}/${id}.txt`;

  const prompt = withFiles("fix it", [
    {
      file: {
        id: RequestFileId.make(id),
        name: "notes.txt",
        mime: "text/plain",
        bytes: 3,
      },
      path: Option.some(path),
    },
  ]);

  // $ARGUMENTS mid-template, and $1 $2, which joins words and drops the apostrophe
  const inside = user(`Triage this: ${prompt}. Then report.`, []);

  const byPosition = user(
    `Look at fix\n${prompt.split(/\s+|'/).slice(1).join(" ")}`,
    [],
  );

  expect(Option.map(inside, (shown) => shown.text)).toEqual(
    Option.some("Triage this: fix it. Then report."),
  );
  expect(Option.map(byPosition, (shown) => shown.text)).toEqual(
    Option.some("Look at fix\nit"),
  );

  for (const shown of [inside, byPosition])
    expect(Option.map(shown, (each) => each.parts)).toEqual(
      Option.some([
        {
          type: "file",
          id,
          name: "notes.txt",
          mime: "text/plain",
          size: "3 B",
        },
      ]),
    );
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (condition: () => boolean) => {
  for (let waited = 0; waited < 3_000 && !condition(); waited += 10)
    await delay(10);

  expect(condition()).toBe(true);
};

const messagesRoute = "GET api/session/:id/message";
const decodeSession = Schema.decodeUnknownSync(SessionId);
const lines: Array<string> = [];

const makeRuntime = (fake: FakeOpenCode, root: string) =>
  ManagedRuntime.make(
    layerClient(fake).pipe(
      Layer.provideMerge(layerPlatform(root)),
      Layer.provideMerge(
        Logger.layer([
          Logger.make(({ message }) => void lines.push(String(message))),
        ]),
      ),
    ),
  );

let root = "";
let fake = new FakeOpenCode();
let runtime = makeRuntime(fake, root);
let session = decodeSession("ses_unseeded");

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/transcript-test-`);
  register(root);
  fake = new FakeOpenCode();
  runtime = makeRuntime(fake, root);

  session = decodeSession(
    fake.seed({ title: "Chat", directory: root, metadata: {} }).id,
  );
  lines.length = 0;
});

afterEach(async () => {
  await runtime.dispose();
  rmSync(root, { recursive: true, force: true });
});

const page = () =>
  runtime.runPromise(
    Effect.flatMap(OpenCode, (oc) => read(oc, { session, limit: 40 })),
  );

/** A follower, and what it holds: each message as it was last sent. */
const followed = async (options: Parameters<typeof follow>[2] = {}) => {
  const sent: Array<TranscriptMessage> = [];
  const held = new Map<string, TranscriptMessage>();
  const ended: Array<string> = [];
  const streams = fake.subscribers();

  runtime.runFork(
    Effect.flatMap(OpenCode, (oc) =>
      follow(oc, session, options).pipe(
        Stream.runForEach((message) =>
          Effect.sync(() => {
            sent.push(message);
            held.set(message.id, message);
          }),
        ),
      ),
    ).pipe(Effect.catch((error) => Effect.sync(() => ended.push(error._tag)))),
  );

  await until(
    () => fake.subscribers() >= streams + (options.live === true ? 2 : 1),
  );

  return { sent, held, ended };
};

const write = (
  type: "user" | "assistant" | "synthetic",
  text: string,
  options: { readonly open?: boolean } = {},
) => fake.write(session, type, text, options) ?? "";

/** What OpenCode now has for a message, as its live text is laid over a read. */
const rewrite = (message: string, ...content: ReadonlyArray<Schema.Json>) => {
  const found = fake.sessions
    .get(session)
    ?.messages.find((each) => each.id === message);

  if (found !== undefined) Object.assign(found, { content });
};

const words = (text: string) => ({ type: "text", text });

const finish = (message: string, text: string) => {
  rewrite(message, words(text));
  fake.complete(session, message);
};

const said = (message: TranscriptMessage | undefined) => [
  message?.text,
  message?.unfinished ?? false,
];

test("a chat opened inside a reply gets it whole, with an after or without", async () => {
  const asked = write("user", "q");
  const reply = write("assistant", "Half a", { open: true });
  const bare = await followed();
  const after = await followed({ after: asked });

  await until(() => after.held.has(reply) && bare.held.has(reply));
  expect(said(after.held.get(reply))).toEqual(["Half a", true]);

  finish(reply, "Half a reply, now whole");

  for (const follower of [bare, after]) {
    await until(() => follower.held.get(reply)?.unfinished !== true);
    expect(said(follower.held.get(reply))).toEqual([
      "Half a reply, now whole",
      false,
    ]);
  }

  // The finished message before it isn't sent again
  expect(bare.held.has(asked)).toBe(false);
});

test("words are sent before their tools finish, then the same message whole", async () => {
  write("user", "q");
  const follower = await followed();
  const reply = write("assistant", "Looking", { open: true });

  const tool = (status: string) => ({
    type: "tool",
    id: "tool_1",
    name: "bash",
    state: { status },
  });

  rewrite(reply, words("Looking"), tool("running"));
  fake.emit(session, "session.text.ended");

  await until(() => follower.held.has(reply));
  expect(said(follower.held.get(reply))).toEqual(["Looking", true]);
  expect(follower.held.get(reply)?.parts).toEqual([tool("running")]);

  rewrite(reply, words("Looking"), tool("completed"));
  fake.complete(session, reply);

  await until(() => follower.held.get(reply)?.unfinished !== true);
  expect(follower.held.get(reply)?.parts).toEqual([tool("completed")]);
});

test("a read that fails after a turn's last message is tried again, with one line for each end of the failure", async () => {
  write("user", "q");
  const follower = await followed();

  await delay(100);
  fake.failNext(messagesRoute);

  const reply = write("assistant", "the last reply");

  await until(() => follower.held.has(reply));
  await until(() => lines.length >= 2);
  expect(lines.filter((line) => line.includes(session))).toHaveLength(2);
});

test("a message landing between the page and the follow is sent, given the page's after", async () => {
  const asked = write("user", "q");
  const before = await page();
  const reply = write("assistant", "landed in between");
  const follower = await followed({ after: before.messages[0]?.id });

  await until(() => follower.held.has(reply));
  expect(before.messages.map((each) => each.id)).toEqual([asked]);

  // And one that holds it all is answered with nothing
  const caughtUp = await followed({ after: reply });

  await delay(100);
  expect(caughtUp.sent).toEqual([]);
});

test("a notice landing after an unfinished reply doesn't end it", async () => {
  write("user", "q");
  const follower = await followed();
  const reply = write("assistant", "Writing", { open: true });
  const notice = write("synthetic", "a notice");

  await until(() => follower.held.has(notice));
  expect(said(follower.held.get(reply))).toEqual(["Writing", true]);
  expect((await page()).messages.map(said)).toContainEqual(["Writing", true]);

  finish(reply, "Writing, now whole");

  await until(() => follower.held.get(reply)?.unfinished !== true);
  expect(said(follower.held.get(reply))).toEqual(["Writing, now whole", false]);
});

test("a follow given no after looks back to a reply still open, however much has landed since", async () => {
  write("user", "q");
  const reply = write("assistant", "Half", { open: true });

  for (let n = 0; n < 60; n++) write("synthetic", `a result ${n}`);

  const follower = await followed();

  finish(reply, "Half, now whole");

  await until(() => follower.held.get(reply)?.text === "Half, now whole");
});

test("a later reply ends a reply left unfinished, and a user's message doesn't", async () => {
  const reply = write("assistant", "cut off", { open: true });

  write("user", "go on");

  expect((await page()).messages.map(said)).toContainEqual(["cut off", true]);

  write("assistant", "going on");

  expect((await page()).messages.map(said)).toContainEqual(["cut off", false]);

  const follower = await followed({ after: reply });

  await until(() => follower.sent.length === 2);
});

test("an after too far back, or gone, ends the follow saying so", async () => {
  const first = write("user", "first");

  for (let n = 0; n < 220; n++) write("assistant", `reply ${n}`);

  for (const after of [first, "msg_gone"]) {
    const follower = await followed({ after });

    await until(() => follower.ended.length === 1);
    expect(follower.ended).toEqual(["AfterNotFound"]);
    expect(follower.sent).toEqual([]);
  }
});

test("brief cuts a long result, a long input and a picture's data, and leaving it out changes nothing", async () => {
  const output = `${"é".repeat(3_000)}END`;
  const picture = "iVBO".repeat(120);
  const patch = `+${"line\n+".repeat(1_500)}`;

  fake.write(session, "user", "look", {
    files: [{ name: "a.png", mime: "image/png", data: picture }],
  });

  const reply = write("assistant", "", { open: true });

  const state = {
    status: "completed",
    input: { path: "a.txt", content: output },
    metadata: { files: [{ file: "a.txt", patch }] },
    content: [
      { type: "text", text: output },
      {
        type: "file",
        name: "shot.png",
        mime: "image/png",
        uri: `data:image/png;base64,${picture}`,
      },
      // Only its address says it's a picture
      {
        type: "file",
        name: "bare.png",
        uri: `data:image/png;base64,${picture}`,
      },
    ],
  };

  rewrite(reply, { type: "tool", id: "tool_1", name: "write", state });
  fake.complete(session, reply);

  const briefly = () =>
    runtime.runPromise(
      Effect.flatMap(OpenCode, (oc) =>
        read(oc, { session, limit: 40, brief: true }),
      ),
    );

  const [cut, asked] = (await briefly()).messages;
  const size = Buffer.byteLength(output);
  const ends = `${"é".repeat(512)}\n…\n${"é".repeat(510)}END`;

  expect(asked?.parts).toEqual([
    { type: "image", mime: "image/png", name: "a.png", size: 360 },
  ]);
  expect(cut?.parts).toEqual([
    {
      type: "tool",
      id: "tool_1",
      name: "write",
      state: {
        status: "completed",
        input: { path: "a.txt", content: ends },
        metadata: { files: [{ file: "a.txt", patch }] },
        content: [
          { type: "text", text: ends, size },
          { type: "file", name: "shot.png", mime: "image/png", size: 360 },
          { type: "file", name: "bare.png", mime: "image/png", size: 360 },
        ],
      },
    },
  ]);

  // Without it, every message is as `toTranscript` reads it
  expect((await page()).messages[0]?.parts).toEqual([
    { type: "tool", id: "tool_1", name: "write", state },
  ]);

  // A follow cuts the same way, and one message read by its id is whole
  const follower = await followed({ brief: true, after: asked?.id });

  await until(() => follower.held.has(reply));
  expect(follower.held.get(reply)).toEqual(cut);

  const whole = await runtime.runPromise(
    Effect.flatMap(OpenCode, (oc) => one(oc, { session, message: reply })),
  );

  expect([whole]).toEqual((await page()).messages.slice(0, 1));
});

test("one message read by its id says when it's unfinished, or that it isn't there", async () => {
  const reply = write("assistant", "Half", { open: true });

  const read = (message: string) =>
    runtime.runPromise(
      Effect.flatMap(OpenCode, (oc) => one(oc, { session, message })).pipe(
        Effect.map((found): ReadonlyArray<unknown> => said(found)),
        Effect.catch((error) => Effect.succeed([error._tag])),
      ),
    );

  expect(await read(reply)).toEqual(["Half", true]);
  expect(await read("msg_gone")).toEqual(["MessageNotFound"]);

  write("user", "go on");
  expect(await read(reply)).toEqual(["Half", true]);

  write("assistant", "going on");
  expect(await read(reply)).toEqual(["Half", false]);
});

test("a live follower who joins midway has the words from before, never fewer than it was sent, reading the reply once", async () => {
  write("user", "q");
  const reply = write("assistant", "One", { open: true });
  const reads = fake.count("GET api/session/:id/message/:id");
  const follower = await followed({ live: true });

  const delta = (ordinal: number, text: string) =>
    fake.emit(session, "session.text.delta", {
      assistantMessageID: reply,
      ordinal,
      delta: text,
    });

  await until(() => follower.held.has(reply));

  rewrite(reply, words("One two"));
  delta(0, " two");
  await until(() => follower.held.get(reply)?.text === "One two");

  // A later part starts while it follows: the first is still there
  rewrite(reply, words("One two three"), words(""));
  fake.emit(session, "session.text.ended", {
    assistantMessageID: reply,
    ordinal: 0,
    text: "One two three",
  });
  fake.emit(session, "session.text.started", {
    assistantMessageID: reply,
    ordinal: 1,
  });
  rewrite(reply, words("One two three"), words("four"));
  delta(1, "four");
  await until(() => follower.held.get(reply)?.text === "One two three\nfour");

  // From here only the deltas carry it: the reply isn't read again
  delta(1, " five");
  await until(
    () => follower.held.get(reply)?.text === "One two three\nfour five",
  );
  expect(fake.count("GET api/session/:id/message/:id") - reads).toBe(1);

  rewrite(reply, words("One two three"), words("four five"));
  fake.complete(session, reply);
  await until(() => follower.held.get(reply)?.unfinished !== true);

  const lengths = follower.sent
    .filter((each) => each.id === reply)
    .map((each) => each.text.length);

  expect(lengths).toEqual(lengths.toSorted((a, b) => a - b));
  expect(follower.held.get(reply)?.text).toBe("One two three\nfour five");
});
