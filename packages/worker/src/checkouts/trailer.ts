/**
 * The run trailer on Upkeep's commits, a pure module. A push carries
 * `Upkeep-Run: <run id>` in its head commit, which is how the server tells
 * its own pushes from anyone else's so they don't queue `watch`, `sync` or
 * branch drift again. The name is `madeByTrailer` in the api, never a copy.
 */
import { madeByTrailer } from "@upkeep/api/github/Schema";

const trailerLine = /^[A-Za-z][A-Za-z0-9-]*: .*$/;
const continuation = /^[ \t]+\S/;
const runLine = new RegExp(`^${madeByTrailer}:\\s*(.*)$`, "i");

/** Run ids a trailer can carry and a shell can quote without thinking. */
export const isSafe = (run: string) => /^[A-Za-z0-9._:-]+$/.test(run);

/** The trailer line for a run. */
export const line = (run: string) => `${madeByTrailer}: ${run}`;

interface Split {
  readonly lines: ReadonlyArray<string>;
  /** Where the last paragraph starts, when it is a trailer block. */
  readonly block: number | undefined;
}

const split = (message: string): Split => {
  const lines = message.trimEnd().split(/\r?\n/);
  let start = lines.length;

  while (start > 0 && (lines[start - 1] ?? "").trim() !== "") start -= 1;

  const paragraph = lines.slice(start);

  const isBlock =
    start > 0 &&
    paragraph.length > 0 &&
    trailerLine.test(paragraph[0] ?? "") &&
    paragraph.every(
      (each) => trailerLine.test(each) || continuation.test(each),
    );

  return { lines, block: isBlock ? start : undefined };
};

/**
 * The message with the run's trailer in its trailer block, or in one made
 * after it. An existing `Upkeep-Run` trailer takes the new run in its place,
 * so adding twice changes nothing and other trailers are kept. Exported as
 * `with`.
 */
const withRun = (message: string, run: string) => {
  const { lines, block } = split(message);

  if (block === undefined) return `${message.trimEnd()}\n\n${line(run)}`;

  const kept: Array<string> = [];
  let placed = false;

  for (const each of lines.slice(block)) {
    if (!runLine.test(each)) kept.push(each);
    else if (!placed) {
      kept.push(line(run));
      placed = true;
    }
  }

  if (!placed) kept.push(line(run));

  return [...lines.slice(0, block), ...kept].join("\n");
};

/** The message without the run trailer in its trailer block, whatever run it names. */
export const without = (message: string) => {
  const { lines, block } = split(message);

  if (block === undefined) return message;

  const kept = lines.slice(block).filter((each) => !runLine.test(each));

  return kept.length === lines.length - block
    ? message
    : [...lines.slice(0, block), ...kept].join("\n").trimEnd();
};

/** The run a commit message's trailer names, when it has one. */
export const runOf = (message: string): string | undefined => {
  const { lines, block } = split(message);

  if (block === undefined) return undefined;

  const found = lines
    .slice(block)
    .flatMap((each) => runLine.exec(each)?.[1]?.trim() ?? []);

  const last = found.at(-1);

  return last === undefined || last === "" ? undefined : last;
};

export { withRun as with };
