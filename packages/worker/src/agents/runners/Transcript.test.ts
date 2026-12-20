/**
 * How OpenCode's messages read as transcript messages: a user message that
 * carried files names them, so a send of only files isn't an empty bubble.
 */
import { expect, test } from "bun:test";
import { Option } from "effect";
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
