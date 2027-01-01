/**
 * What the foot of a chat shows of a permission: nothing but a line while a
 * coordinator is answering it, and its card once it's the user's.
 */
import { expect, test } from "bun:test";
import type { Held } from "@upkeep/api/held/Schema";
import { CoordinatorId, HeldId, SessionId } from "@upkeep/api/ids";
import { DateTime } from "effect";
import { needsOf } from "../needs/groups.ts";
import { answeringBy, askingBy } from "../sessions/nav.ts";
import { promptsOf } from "./prompts.ts";

const general = CoordinatorId.make("general");
const session = SessionId.make("ses_builder");

const asked: Held = {
  id: HeldId.make("held_1"),
  kind: "permission",
  coordinator: general,
  title: "builder asks: ffmpeg",
  summary: "ffmpeg\nPermission per_1",
  choices: [],
  about: { session },
  urgent: true,
  area: "personal",
  state: "open",
  createdAt: DateTime.makeUnsafe(0),
};

// Long past: only the server says when a coordinator's time is up, never this clock
const held: Held = Object.assign({}, asked, {
  withCoordinator: { coordinator: general, until: DateTime.makeUnsafe(1000) },
});

const chat = {
  within: new Set([session]),
  everywhere: false,
  peeked: new Set<HeldId>(),
};

test("a coordinator has it: no card and nothing counted, until its card is asked for", () => {
  for (const everywhere of [false, true]) {
    const prompts = promptsOf([held], { ...chat, everywhere });

    expect(prompts).toEqual({ cards: [], held: [held] });
  }

  expect(needsOf([held]).permissions).toEqual([]);
  expect(askingBy([held]).size).toBe(0);
  expect(answeringBy([held]).get(session)).toBe(general);
  expect(
    promptsOf([held], { ...chat, peeked: new Set([held.id]) }).cards,
  ).toEqual([held]);
});

test("it passed on: a card and a count, and no line", () => {
  const passed: Held = Object.assign({}, asked, {
    passedOn: { at: DateTime.makeUnsafe(1000), reason: "Late" },
  });

  expect(promptsOf([passed], chat)).toEqual({ cards: [passed], held: [] });
  expect(askingBy([passed]).get(session)).toBe(1);
  expect(answeringBy([passed]).size).toBe(0);
});

test("one on the user's list, or with nobody to ask, has no coordinator and shows at once", () => {
  expect(promptsOf([asked], chat)).toEqual({ cards: [asked], held: [] });
  expect(promptsOf([asked], { ...chat, within: undefined }).cards).toEqual([
    asked,
  ]);
});

test("a session asking the user too says that, not that it waits for its coordinator", () => {
  const other: Held = Object.assign({}, asked, { id: HeldId.make("held_2") });

  expect(askingBy([held, other]).get(session)).toBe(1);
  expect(answeringBy([held, other]).size).toBe(0);
});
