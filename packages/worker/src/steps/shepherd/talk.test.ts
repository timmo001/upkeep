/**
 * What a Shepherd fix says on GitHub, read from the agent's last words, as
 * properties: each line maps to the item of its number, only items a person or
 * Copilot wrote get a line, and no line the agent wrote differently is read.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { keyOf, type EventKind } from "./PullRequests.ts";
import { parse, threadOf, unsaid, type Item, type Voices } from "./Talk.ts";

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

// The thread is a bot's; the comment and the review are people's
const voices: Voices = new Map([
  [keyOf("a/b", 1, "thread", "b:c1"), { of: "bot-thread" }],
  [keyOf("a/b", 1, "comment", "c"), { of: "person", person: null }],
  [keyOf("a/b", 1, "review", "d"), { of: "person", person: null }],
]);

test("each item line maps to the item of its number, in the order given", () => {
  const said = [
    "Fixed the test and kept the name.",
    "",
    "Row: Check fixed in tests or fixtures only",
    "Item 2: resolve",
    "item 3: reply We keep the old name, as the docs link to it.",
    "Item 3: evidence bun test src/menu: 12 pass, 0 fail",
  ].join("\n");

  // A reply to a person's item is only ever told to the user
  expect(parse(said, items, voices)).toEqual([
    { key: keyOf("a/b", 1, "thread", "b:c1"), action: "resolve", text: null },
    {
      key: keyOf("a/b", 1, "comment", "c"),
      action: "tell",
      text: "We keep the old name, as the docs link to it.",
    },
  ]);
});

test("a person's item is answered only by resolving it", () => {
  const talk = parse(
    "Item 2: reply Kept.\nItem 3: tell Renamed it.\nItem 4: tell Done.\nItem 4: resolve",
    items,
    voices,
  );

  expect(unsaid(items, talk, voices)).toEqual([
    keyOf("a/b", 1, "comment", "c"),
  ]);
});

test("an item with no such number, or a reply with nothing to say, is left out", () => {
  expect(
    parse("Item 9: resolve\nItem 2: reply\nItem 1: shrug", items, voices),
  ).toEqual([]);
  expect(parse(null, items, voices)).toEqual([]);
});

const action = gen.constantFrom("resolve", "reply", "tell");

const words = gen.stringOf(gen.constantFrom(..."abc xyz.,".split("")), {
  minLength: 0,
  maxLength: 20,
});

propTest(
  "a line is read for exactly the items a person wrote, and a reply only with words and never to a person",
  property(
    gen.int({ min: 0, max: 8 }),
    action,
    words,
    (number, which, text, cx) => {
      const said = `Item ${number}: ${which} ${text}`;
      const talk = parse(said, items, voices);
      const target = items[number - 1];

      const writtenByPerson =
        target !== undefined &&
        ["thread", "comment", "review"].some((each) =>
          target.key.includes(`:${each}:`),
        );

      const expected =
        !writtenByPerson || (which !== "resolve" && text.trim() === "") ? 0 : 1;

      cx.collect(String(expected));

      expect(talk).toHaveLength(expected);

      for (const say of talk) {
        expect(say.key).toBe(target?.key ?? "");
        expect(say.action).toBe(
          which === "reply" && voices.get(say.key)?.of === "person"
            ? "tell"
            : which,
        );
        expect(say.text).toBe(which === "resolve" ? null : text.trim());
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
      expect(parse(lines.join("\n"), items, voices)).toEqual([]);
    },
  ),
);

test("a review thread's node id is the first part of its key's id", () => {
  expect(threadOf(keyOf("a/b", 1, "thread", "PRRT_x:c3"))).toBe("PRRT_x");
  expect(threadOf(keyOf("a/b", 1, "comment", "c3"))).toBeNull();
});
