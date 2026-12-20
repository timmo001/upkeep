/**
 * Pure: how a session's exported info changes on its way to another machine.
 * A session started in a Herdr terminal is a plain one on the new machine, so
 * its marking says `headless`, and every moved session is tagged with its move,
 * which is how a landing that ran twice finds the copy it already made. A
 * session carrying no marking of Upkeep's is tagged beside, not inside, so the
 * move doesn't make it look like one Upkeep started.
 */
import type { Transcript } from "@upkeep/api/moves/Schema";
import { Schema } from "effect";

const isObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

const isString = Schema.is(Schema.String);

const isNumber = Schema.is(Schema.Number);

export const movedKey = "upkeepMoved";

/** The move a landed copy carries, or none. */
export const movedOf = (
  metadata: Schema.Json | null | undefined,
): string | undefined => {
  if (metadata === undefined || metadata === null || !isObject(metadata))
    return undefined;

  const moved = metadata[movedKey];

  return isString(moved) ? moved : undefined;
};

/** Whether the exported session was archived when it was read. */
export const wasArchived = (
  info: Readonly<Record<string, Schema.Json>>,
): boolean => {
  const time = info["time"];

  return isObject(time) && isNumber(time["archived"]);
};

const followed = (marking: Readonly<Record<string, Schema.Json>>) =>
  marking["runner"] === "herdr" ? { ...marking, runner: "headless" } : marking;

export const retarget = (
  info: Transcript["info"],
  move: string,
): Transcript["info"] => {
  const found = info["metadata"];
  const metadata = isObject(found) ? found : {};
  const marking = metadata["upkeep"];

  return {
    ...info,
    metadata: Object.fromEntries([
      ...Object.entries(metadata),
      ...(isObject(marking) ? [["upkeep", followed(marking)] as const] : []),
      [movedKey, move],
    ]),
  };
};
