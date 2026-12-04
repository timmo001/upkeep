/** Reading what a Shepherd fix says on GitHub from the agent's last words. */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { parse } from "./Talk";

const event = (id: string, kind: Domain.ShepherdEventKind) =>
  ({
    id,
    pr: "01PR",
    key: `${kind}:${id}`,
    kind,
    title: id,
    url: null,
    author: "someone",
    trusted: true,
    at: 1,
    run: "01RUN",
  }) satisfies Domain.ShepherdEvent;

const events = [
  event("a", "check"),
  event("b", "thread"),
  event("c", "comment"),
];

test("each item line maps to the event of its number, in the order given", () => {
  const said = [
    "Fixed the test and kept the name.",
    "",
    "Row: Check fixed in tests or fixtures only",
    "Item 2: resolve",
    "item 3: reply We keep the old name, as the docs link to it.",
    "Item 3: evidence bun test src/menu: 12 pass, 0 fail",
  ].join("\n");

  expect(parse(said, events)).toEqual([
    { event: "b", action: "resolve", text: null },
    {
      event: "c",
      action: "reply",
      text: "We keep the old name, as the docs link to it.",
    },
    {
      event: "c",
      action: "evidence",
      text: "bun test src/menu: 12 pass, 0 fail",
    },
  ]);
});

test("an item with no such number, or a reply with nothing to say, is left out", () => {
  expect(
    parse("Item 9: resolve\nItem 2: reply\nItem 1: shrug", events),
  ).toEqual([]);
  expect(parse(null, events)).toEqual([]);
});
