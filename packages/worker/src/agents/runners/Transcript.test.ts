/**
 * How OpenCode's messages read as transcript messages: a user message that
 * carried files names them, so a send of only files isn't an empty bubble.
 */
import { expect, test } from "bun:test";
import { Option, type Schema } from "effect";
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
