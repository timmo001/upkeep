/**
 * Properties of the chat's transcript model: messages and rewrites of them,
 * applied in order, give the final messages; applying one again changes
 * nothing; and an older page put in front never reorders what's there.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import {
  applyMessage,
  empty,
  fromPage,
  markdownOf,
  mergeLatest,
  prependPage,
  textPrint,
  textWithSkills,
  type Transcript,
} from "./transcript.ts";

test("Copy and Export take what was typed for a command's message", () => {
  const message = {
    id: "msg_1",
    role: "user" as const,
    text: "A page of instructions",
    command: { name: "triage", text: "the login bug" },
    at: DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
  };

  const markdown = markdownOf("Title", "Agent", [message]);

  expect(textWithSkills(message)).toBe("/triage the login bug");
  expect(markdown).toContain("/triage the login bug");
  expect(markdown).not.toContain(message.text);
});

const message = (id: string, text: string): TranscriptMessage => ({
  id,
  role: "assistant",
  text,
  at: DateTime.makeUnsafe(0),
});

const idGen = gen.int(0, 9).map((n) => `m${n}`);

const writes = gen.array(
  gen.record({ id: idGen, text: gen.constantFrom("a", "b", "c", "d") }),
  { minLength: 0, maxLength: 20 },
);

/** The messages the writes leave: first seen first, each with its latest text. */
const finalOf = (all: ReadonlyArray<{ id: string; text: string }>) => {
  const latest = new Map<string, string>();

  for (const each of all) latest.set(each.id, each.text);

  return [...latest.entries()].map(([id, text]) => message(id, text));
};

const apply = (all: ReadonlyArray<{ id: string; text: string }>) =>
  all.reduce<Transcript>(
    (transcript, each) => applyMessage(transcript, message(each.id, each.text)),
    empty,
  );

propTest(
  "messages and rewrites applied in order give the final messages",
  property(writes, (all) => {
    expect(apply(all).messages).toEqual(finalOf(all));
  }),
);

propTest(
  "applying a message already applied changes nothing",
  property(writes, (all) => {
    const transcript = apply(all);

    for (const each of all.slice(-3)) {
      const again = applyMessage(transcript, message(each.id, each.text));
      const known = transcript.messages.find((m) => m.id === each.id);

      // Only the latest text of an id is current, so an earlier one is a rewrite back
      if (known?.text === each.text) expect(again).toBe(transcript);
    }
  }),
);

propTest(
  "a rewrite changes only its own message, in place",
  property(
    gen.tuple(writes, idGen, gen.constantFrom("x", "y")),
    ([all, id, text]) => {
      const before = apply(all);
      const after = applyMessage(before, message(id, text));

      const known = before.messages.findIndex((m) => m.id === id);

      if (known === -1) {
        expect(after.messages.slice(0, -1)).toEqual([...before.messages]);
        expect(after.messages.at(-1)?.id).toBe(id);

        return;
      }

      expect(after.messages.map((m) => m.id)).toEqual(
        before.messages.map((m) => m.id),
      );

      for (const [index, each] of after.messages.entries()) {
        const was = before.messages[index];

        if (index !== known && was !== undefined) expect(each).toBe(was);
      }
    },
  ),
);

propTest(
  "an older page put in front never reorders what is there",
  property(
    gen.tuple(
      gen.array(idGen, { minLength: 0, maxLength: 8 }),
      gen.array(
        gen.int(10, 19).map((n) => `m${n}`),
        {
          minLength: 0,
          maxLength: 8,
        },
      ),
    ),
    ([kept, older]) => {
      const keep = [...new Set(kept)];
      const page = [...new Set(older)];

      const transcript = fromPage({
        messages: keep.toReversed().map((id) => message(id, "now")),
        next: "cursor",
      });

      const after = prependPage(transcript, {
        messages: [...page.toReversed(), ...keep.slice(0, 2)].map((id) =>
          message(id, "then"),
        ),
        next: undefined,
      });

      expect(after.messages.slice(page.length).map((m) => m.id)).toEqual(keep);
      expect(after.messages.slice(0, page.length).map((m) => m.id)).toEqual(
        page,
      );
      expect(after.older).toBeUndefined();

      for (const each of after.messages.slice(page.length))
        expect(each.text).toBe("now");
    },
  ),
);

propTest(
  "reading the newest page again keeps what is there and adds only what's new",
  property(writes, (all) => {
    const transcript = apply(all);
    const page = { messages: transcript.messages.toReversed() };

    expect(mergeLatest(transcript, page)).toBe(transcript);

    const extra = message("new", "fresh");

    const merged = mergeLatest(transcript, {
      messages: [extra, ...page.messages],
    });

    expect(merged.messages).toEqual([...transcript.messages, extra]);
  }),
);

propTest(
  "a newest page reaching further back than what is kept goes in front of it",
  property(writes, (all) => {
    const { messages } = apply(all);
    const held = messages.slice(Math.floor(messages.length / 2));

    const merged = mergeLatest(
      { messages: held, older: held[0]?.id },
      { messages: messages.toReversed(), next: undefined },
    );

    expect(merged.messages).toEqual(messages);

    if (held.length < messages.length) expect(merged.older).toBeUndefined();
  }),
);

test("a reply that gains its pictures replaces the one without", () => {
  const bare = message("a", "![shot](/tmp/shot.png)");

  const sent: TranscriptMessage = Object.assign({}, bare, {
    media: [{ path: "/tmp/shot.png", status: "missing" as const }],
  });

  const next = applyMessage(fromPage({ messages: [bare] }), sent);

  expect(next.messages).toEqual([sent]);
  expect(textPrint(sent)).not.toBe(textPrint(bare));
});
