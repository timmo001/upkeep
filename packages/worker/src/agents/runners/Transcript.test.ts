/**
 * How OpenCode's messages read as transcript messages: a user message that
 * carried files names them, so a send of only files isn't an empty bubble.
 */
import { expect, test } from "bun:test";
import { Option, type Schema } from "effect";
import { RequestFileId } from "@upkeep/api/files";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { withFiles } from "./Attachments.ts";
import { toTranscript } from "./Transcript.ts";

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
