/**
 * What a proposal read when it was made, as a hash of the entry it replaces,
 * so landing can tell the entry moved on since. `none` says the entry wasn't
 * on the page, so a later entry of that name is also a change.
 */
import { entryText } from "@upkeep/api/wiki/sections";
import { Effect } from "effect";
import { sha256HexText } from "../tokens/hash.ts";

export const baseHashOf = (markdown: string, heading: string) => {
  const entry = entryText(markdown, heading);

  return entry === undefined
    ? Effect.succeed("none")
    : sha256HexText(entry).pipe(Effect.orDie);
};
