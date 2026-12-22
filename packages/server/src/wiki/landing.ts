/**
 * What a failed commit or push was about. Pure: output in, findings out, so
 * it's property-tested without a checkout. (What one landing may take is
 * `@upkeep/api/wiki/landing`, shared with the `wiki-filing` step's pick.)
 *
 * A check's refusal is a row's to answer for only when every finding in it
 * names exactly that row's page file, and only the findings the page didn't
 * already have before the row are the row's.
 */
import { Schema } from "effect";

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

/** One finding of a check: the file it names, what it says without where, and the line as printed. */
export interface Finding {
  readonly file: string;
  readonly what: string;
  readonly text: string;
}

/** A markdownlint finding: `<file>.md:<line>[:<column>] [error] <rule> <what>`, as markdownlint-cli2 prints it. */
const lintLine =
  /^(\S+\.md):\d+(?::\d+)?\s+(?:(?:error|warning)\s+)?(.*\bMD\d{3}\b.*)$/;

/** A wiki check finding: `<file>.md: <what>`, as `checks/wiki.ts` prints it. */
const checkLine = /^(\S+\.md): (.+)$/;

/** The findings in a check's output, without the hook's own boilerplate. */
export const findingsOf = (output: string): ReadonlyArray<Finding> =>
  output.split("\n").flatMap((raw) => {
    const text = raw.trim();
    const found = lintLine.exec(text) ?? checkLine.exec(text);

    return found?.[1] === undefined || found[2] === undefined
      ? []
      : [{ file: found[1], what: found[2], text }];
  });

/**
 * A check's refusal in a line: which check failed, then its first finding (or
 * the end of its output when it has none), so what holds it says both however
 * short it's cut. A markdownlint rule names the linter; any other check is
 * named by the command it ran in.
 */
export const failedCheck = (
  command: string,
  findings: ReadonlyArray<Finding>,
  output = "",
) => {
  const [first, ...more] = findings;

  const check =
    first !== undefined && /\bMD\d{3}\b/.test(first.what)
      ? "markdownlint"
      : command.split(" ").slice(0, 2).join(" ");

  const found =
    first?.text ?? output.replaceAll(/\s+/g, " ").trim().slice(-300);

  return `${check} failed: ${found}${more.length === 0 ? "" : ` (and ${more.length} more)`}`;
};

/**
 * The findings, when the refusal is about this page's own file (the
 * repo-relative path the checks print, exactly): at least one, and none naming
 * another file, which a vault-wide breakage would do to every row.
 */
export const ownFindings = (output: string, file: string) => {
  const findings = findingsOf(output);

  return findings.length > 0 && findings.every((found) => found.file === file)
    ? findings
    : undefined;
};

/** Each of `findings` that `before` doesn't account for, matched one for one by `key`. */
const unmatched = <Found extends Finding>(
  findings: ReadonlyArray<Found>,
  before: ReadonlyArray<Finding>,
  key: (found: Finding) => string,
) => {
  const left = new Map<string, number>();

  for (const found of before)
    left.set(key(found), (left.get(key(found)) ?? 0) + 1);

  return findings.filter((found) => {
    const count = left.get(key(found)) ?? 0;

    if (count === 0) return true;

    left.set(key(found), count - 1);

    return false;
  });
};

/**
 * The findings the page didn't already have: each of `findings` that `before`
 * (the page's findings without the row) doesn't account for, by what it says
 * and not where, so a line moving down the page doesn't make it new.
 */
export const newFindings = <Found extends Finding>(
  findings: ReadonlyArray<Found>,
  before: ReadonlyArray<Finding>,
) => unmatched(findings, before, (found) => found.what);

/** The same across the whole vault, which names its pages: by file and what each says. */
export const broughtFindings = <Found extends Finding>(
  after: ReadonlyArray<Found>,
  before: ReadonlyArray<Finding>,
) => unmatched(after, before, (found) => `${found.file}\n${found.what}`);
