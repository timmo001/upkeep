/** The prompt a thread has never had, and the line a lone card carries. */
import { expect, test } from "bun:test";
import { askedAs, promptOf, sameCard, threadLink, withNote } from "./card.ts";

const card = [
  ":::question",
  "Run `dot run` on Station?",
  "",
  "| | |",
  "| --- | --- |",
  "| Asked by | Build (Station) |",
  "",
  "- [ ] Allow once",
  ":::",
].join("\n");

test("a card is never worded as one the thread has had, however many there were", () => {
  const used = new Set<string>();

  for (const again of [false, false, false, true, true, false, true]) {
    const made = askedAs(card, used, { again });

    expect(used.has(promptOf(made))).toBe(false);
    expect(sameCard(card, made)).toBe(true);
    used.add(promptOf(made));
  }
});

test("a prompt with a replacement pattern in it is kept as written", () => {
  const odd = card.replace("`dot run`", () => "`echo $& $'`");

  expect(promptOf(askedAs(odd, new Set(), { again: true }))).toBe(
    "Run `echo $& $'` on Station? (still waiting)",
  );
});

test("a note goes under the table, and a thread's link survives its subject", () => {
  expect(withNote(card, "Why.")).toContain("| Build (Station) |\n\nWhy.\n\n");
  expect(threadLink("msg_1", "Fix [it] `now`")).toBe(
    "[Fix it now](#thread=msg_1)",
  );
  expect(threadLink("msg_1", "msg_1")).toBe("[open it](#thread=msg_1)");
});
