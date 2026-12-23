import { expect, test } from "bun:test";
import { inert } from "./inert.ts";

// As OpenCode 2.6.7 splits a command's text for `$1`, `$2`
const pieces = (text: string) =>
  (text.match(/(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi) ?? []).map(
    (piece) => piece.replace(/^["']|["']$/g, ""),
  );

const shellLine = /!`([^`]+)`/;

test.each([
  "!`x`",
  "!\n`x`",
  "!\"'`x`'\"",
  "! `x`",
  "hello! world",
  "a! b `x` ",
  "look!",
  "`x` a! b",
  "`x`! extra",
  '"`x`"',
  "'`x`'",
  '"" `x`',
  "[Image 1]`x`",
  '` "x`"',
  "` x`",
  '"`x`',
  "x! y! `z`",
])("no shell line however %j is joined", (text) => {
  const sent = inert(text);
  const parts = ["", sent, ...pieces(sent)];

  // Up to three side by side, after a template's `!` or before its backtick
  const joins = parts.flatMap((a) =>
    parts.flatMap((b) => parts.map((c) => a + b + c)),
  );

  for (const joined of joins) {
    expect(`Done!${joined} \`tail\``).not.toMatch(shellLine);
    expect(`Check ${joined}\`tail\``).not.toMatch(shellLine);
  }
});

test.each([
  "if (!x) return a !== b;",
  "```ts\nif (!x) {}\n```",
  "````md\n```\n````",
  "packages/worker/src/Runners.ts:63",
  "the [docs](a.md) say name`",
])("%j is sent as it was", (text) => {
  expect(inert(text)).toBe(text);
});

test("inline code gets only an invisible space before it", () => {
  expect(inert("Rename `name` please")).toBe("Rename \u200B`name` please");
});
