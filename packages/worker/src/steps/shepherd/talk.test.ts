/**
 * What a Shepherd fix says on GitHub, read from the agent's last words, as
 * properties: each line maps to the item of its number, only items a person or
 * Copilot wrote get a line, and no line the agent wrote differently is read.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { keyOf, type EventKind } from "./PullRequests.ts";
import { parse, threadOf, type Item } from "./Talk.ts";

const item = (id: string, kind: EventKind): Item => ({
  key: keyOf("a/b", 1, kind, id),
  title: id,
  author: "someone",
});

const items = [
  item("a", "check"),
  item("b:c1", "thread"),
  item("c", "comment"),
  item("d", "review"),
  item("e", "conflict"),
];

test("each item line maps to the item of its number, in the order given", () => {
  const said = [
    "Fixed the test and kept the name.",
    "",
    "Row: Check fixed in tests or fixtures only",
    "Item 2: resolve",
    "item 3: reply We keep the old name, as the docs link to it.",
    "Item 3: evidence bun test src/menu: 12 pass, 0 fail",
  ].join("\n");

  expect(parse(said, items)).toEqual([
    { key: keyOf("a/b", 1, "thread", "b:c1"), action: "resolve", text: null },
    {
      key: keyOf("a/b", 1, "comment", "c"),
      action: "reply",
      text: "We keep the old name, as the docs link to it.",
    },
  ]);
});

test("an item with no such number, or a reply with nothing to say, is left out", () => {
  expect(parse("Item 9: resolve\nItem 2: reply\nItem 1: shrug", items)).toEqual(
    [],
  );
  expect(parse(null, items)).toEqual([]);
});

const action = gen.constantFrom("resolve", "reply");

const words = gen.stringOf(gen.constantFrom(..."abc xyz.,".split("")), {
  minLength: 0,
  maxLength: 20,
});

propTest(
  "a line is read for exactly the items a person wrote, and a reply only with words",
  property(
    gen.int({ min: 0, max: 8 }),
    action,
    words,
    (number, which, text, cx) => {
      const said = `Item ${number}: ${which} ${text}`;
      const talk = parse(said, items);
      const target = items[number - 1];

      const writtenByPerson =
        target !== undefined &&
        ["thread", "comment", "review"].some((each) =>
          target.key.includes(`:${each}:`),
        );

      const expected =
        !writtenByPerson || (which === "reply" && text.trim() === "") ? 0 : 1;

      cx.collect(String(expected));

      expect(talk).toHaveLength(expected);

      for (const say of talk) {
        expect(say.key).toBe(target?.key ?? "");
        expect(say.action).toBe(which);
        expect(say.text).toBe(which === "reply" ? text.trim() : null);
      }
    },
  ),
);

propTest(
  "lines that aren't item lines are never read as talk",
  property(
    gen.array(
      gen.constantFrom(
        "Row: Small docs, strings, skill text",
        "Evidence: 4 pass",
        "Stop: unsure",
        "Items 1: resolve",
        "Item one: resolve",
        "Fixed it.",
        "",
      ),
      { maxLength: 6 },
    ),
    (lines) => {
      expect(parse(lines.join("\n"), items)).toEqual([]);
    },
  ),
);

test("a review thread's node id is the first part of its key's id", () => {
  expect(threadOf(keyOf("a/b", 1, "thread", "PRRT_x:c3"))).toBe("PRRT_x");
  expect(threadOf(keyOf("a/b", 1, "comment", "c3"))).toBeNull();
});
