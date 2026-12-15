/**
 * Tests how the chat display settings decode: a stored record with keys
 * missing takes their defaults and keeps the rest, and a missing or unreadable
 * record is all defaults.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Domain } from "@upkeep/api";

const entryGen = gen.oneOf(
  gen
    .constantFrom(true, false)
    .map((value) => ["openThinking", value] as const),
  gen.constantFrom(true, false).map((value) => ["openTools", value] as const),
);

describe("decodeChatSettings", () => {
  test("a missing or unreadable record is all defaults", () => {
    for (const stored of [null, undefined, "", "not json", "[]", "null"]) {
      expect(Domain.decodeChatSettings(stored)).toEqual(
        Domain.defaultChatSettings,
      );
    }
  });

  propTest(
    "keys that are stored are kept and the rest take their defaults",
    property(gen.array(entryGen, { minLength: 0, maxLength: 4 }), (entries) => {
      const stored = Object.fromEntries(entries);
      const decoded = Domain.decodeChatSettings(JSON.stringify(stored));

      expect(decoded).toEqual({ ...Domain.defaultChatSettings, ...stored });
    }),
  );
});
