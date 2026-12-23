/**
 * What a leading `/name` in the box means, read against the chat's catalogue:
 * a command for OpenCode, one of Upkeep's own, or only words, such as a path.
 * Without a catalogue everything is words.
 */
import { UpkeepAction, type Catalog } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";

export type Typed =
  | {
      readonly kind: "command";
      readonly name: string;
      readonly text: string;
    }
  | {
      readonly kind: "upkeep";
      readonly action: UpkeepAction;
      readonly text: string;
    }
  | { readonly kind: "text" };

const words: Typed = { kind: "text" };

const leading = /^\/(\S+)(?:\s+([\s\S]*))?$/;

const isOwn = Schema.is(UpkeepAction);

/** Whether the box holds what may be a command, so the catalogue is wanted. */
export const opensSlash = (text: string) => text.trimStart().startsWith("/");

export const readSlash = (
  text: string,
  catalog: Catalog | undefined,
): Typed => {
  const match = leading.exec(text.trim());
  const name = match?.[1];

  if (catalog === undefined || name === undefined) return words;

  const args = match?.[2] ?? "";

  if (isOwn(name)) return { kind: "upkeep", action: name, text: args };

  return catalog.commands.some((each) => each.name === name)
    ? { kind: "command", name, text: args }
    : words;
};
