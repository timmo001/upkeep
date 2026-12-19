/**
 * Pins, the pure part of drift's `pins` check: the data a finding carries,
 * which files an update command changed, and whether the change is a pin move
 * or needs a review. A pin move touches only the tool's `pins` globs (and
 * `tooling.yml`, which drift rewrites itself); one file outside them makes it
 * a review. Anything about what to review is written as a plain sentence for
 * the agent step.
 */
import { Json } from "@upkeep/api/ids";
import { Schema } from "effect";
import { minimatch } from "minimatch";
import { toolingFile, type Tool } from "./tooling.ts";

/** Why a finding stays for the agent step, when it does. */
export const Reason = Schema.Literals(["review", "checks"]);

export type Reason = typeof Reason.Type;

/** What a `pins` finding carries from `check` through `act` to the review step. */
export const PinData = Schema.Struct({
  tool: Schema.String,
  from: Schema.String,
  to: Schema.String,
  update: Schema.optionalKey(Schema.String),
  /** The globs an update may change. */
  pins: Schema.Array(Schema.String),
  review: Schema.optionalKey(Schema.String),
  /** Set once `act` kept the finding for a review. */
  reason: Schema.optionalKey(Reason),
  /** What made it need one, in a sentence. */
  why: Schema.optionalKey(Schema.String),
  /** The branch the review lands on. */
  ref: Schema.optionalKey(Schema.NonEmptyString),
});

export type PinData = typeof PinData.Type;

export const decodePin = Schema.decodeUnknownOption(PinData);

export const encodePin = Schema.encodeSync(PinData);

/** The globs an update may change: the tool's `pins`, else `tooling.yml` alone. */
export const pinsOf = (tool: Pick<Tool, "pins">) => tool.pins ?? [toolingFile];

/** Whether a file is inside any of the globs. */
export const matchesPins = (file: string, pins: ReadonlyArray<string>) =>
  pins.some((glob) => minimatch(file, glob, { dot: true }));

/** The files outside the pins that an update changed; `tooling.yml` is drift's own to write, so it never counts. */
export const outsidePins = (
  changed: ReadonlyArray<string>,
  pins: ReadonlyArray<string>,
) => changed.filter((file) => file !== toolingFile && !matchesPins(file, pins));

/** A pin move changes nothing but the pins; one file beyond them needs a review. */
export const classify = (
  changed: ReadonlyArray<string>,
  pins: ReadonlyArray<string>,
) => (outsidePins(changed, pins).length === 0 ? "pin" : "review");

/**
 * The paths in `git status --porcelain=v1 -z --untracked-files=all`: each
 * entry is `XY path`, and a rename or copy is followed by the path it came
 * from, which counts as changed too.
 */
export const changedFiles = (status: string) => {
  const entries = status.split("\0").filter((entry) => entry !== "");
  const files: Array<string> = [];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? "";

    files.push(entry.slice(3));

    if (entry.startsWith("R") || entry.startsWith("C")) {
      index += 1;

      const from = entries[index];

      if (from !== undefined) files.push(from);
    }
  }

  return files;
};

/** What a person or agent needs to review a release that moved. */
export const needsReview = (
  tool: Pick<PinData, "tool" | "from" | "update" | "review" | "to">,
  outside: ReadonlyArray<string>,
) =>
  [
    `${tool.tool} moved from ${tool.from} to ${tool.to} and needs a review`,
    outside.length > 0
      ? `: its update changed ${outside.join(", ")}.`
      : tool.update === undefined
        ? ": the repository depends on its behaviour."
        : ".",
    tool.review === undefined ? "" : ` ${tool.review}`,
    ` Release notes: https://github.com/${tool.tool}/releases/tag/${tool.to}, compare: https://github.com/${tool.tool}/compare/${tool.from}...${tool.to}.`,
    ` Once it's reviewed, ${tool.update === undefined ? "" : `run \`${tool.update} ${tool.to}\`, `}set its \`reviewed\` to ${tool.to} in ${toolingFile}, and push to the default branch.`,
  ].join("");

/** A finding's data as the plain JSON a `Finding` carries. */
export const dataOf = (data: PinData): Json => encodePin(data);
