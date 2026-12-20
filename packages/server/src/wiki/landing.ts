/**
 * What one landing may take, and what a failed commit or push was about.
 * Pure: rows in, rows out, so both are property-tested without a checkout.
 *
 * A landing writes each page once per entry. Two rows for the same entry, or a
 * whole-page row (a new page, or a fix with no heading) beside anything else
 * for its page, would overwrite each other inside one commit, so the first
 * is taken and the rest wait for the next landing, each applied to the page as
 * the one before left it. The page after landing in batches is therefore the
 * page after applying the rows one at a time, in order.
 */
import { Schema } from "effect";
import { named } from "./rewrite.ts";

export interface Landable {
  readonly path: string;
  readonly kind: string;
  readonly heading: string | null;
}

/** Whether the row rewrites its whole page rather than one entry. */
const wholePage = (row: Landable) =>
  row.kind === "new-page" || row.heading === null;

/**
 * The rows, in order, that one landing takes: per page, the longest run from
 * its first row in which no entry repeats and no whole-page row shares the
 * page. The run stops at the first row that doesn't fit, so a later row never
 * lands ahead of an earlier one for the same page. The first row always fits,
 * so repeated landings always finish.
 */
export const nextLanding = <Row extends Landable>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  interface Page {
    taken: number;
    whole: boolean;
    closed: boolean;
    readonly entries: Set<string>;
  }

  const pages = new Map<string, Page>();
  const taking: Array<Row> = [];

  for (const row of rows) {
    const page = pages.get(row.path) ?? {
      taken: 0,
      whole: false,
      closed: false,
      entries: new Set<string>(),
    };

    pages.set(row.path, page);

    if (page.closed) continue;

    const entry = row.heading === null ? "" : named(row.heading);

    const clashes = wholePage(row)
      ? page.taken > 0
      : page.whole || page.entries.has(entry);

    if (clashes) {
      page.closed = true;
      continue;
    }

    page.taken += 1;
    page.whole = wholePage(row);
    page.entries.add(entry);
    taking.push(row);
  }

  return taking;
};

/** The vault's checks (its lint, its wiki check) refused the commit or push, as opposed to git or the remote failing. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()(
  "CheckFailed",
  { command: Schema.String, message: Schema.String },
) {}

/**
 * Whether a failed `git commit` or `git push` was a check refusing: a hook
 * says so in its own words, while git and the remote put a `fatal:` line, a
 * `! [rejected]` ref line or a `To <url>` line in theirs, which no row can
 * fix by changing its text.
 */
export const isCheckFailure = (output: string) =>
  !/^(?:fatal:|error: (?:could not|unable to|cannot)|To |[ \t]*! \[)/m.test(
    output,
  );

/** A markdownlint finding: `<file>.md:<line>[:<column>] <rule> <what>`, as markdownlint-cli2 prints it. */
const lintLine = /^(\S+\.md):\d+(?::\d+)?\s.*\bMD\d{3}\b/;

/** The markdownlint findings in a check's output, one per line, without the hook's own boilerplate. */
const findingsOf = (output: string) =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => lintLine.test(line));

/** What to say about a check's refusal: its markdownlint findings, or the end of its output when it has none. */
export const findingOf = (output: string) => {
  const findings = findingsOf(output);

  return findings.length > 0
    ? findings.join("; ")
    : output.replaceAll(/\s+/g, " ").trim().slice(-300);
};

/**
 * The finding that is about this page's own file, or undefined when the
 * refusal isn't the row's to answer for: no file named at all, or any finding
 * naming another file, which a vault-wide breakage would do to every row.
 */
export const ownFinding = (output: string, path: string) => {
  const findings = findingsOf(output);

  const own = (line: string) => {
    const file = lintLine.exec(line)?.[1] ?? "";

    return file === `${path}.md` || file.endsWith(`/${path}.md`);
  };

  return findings.length > 0 && findings.every(own)
    ? findings.join("; ")
    : undefined;
};
