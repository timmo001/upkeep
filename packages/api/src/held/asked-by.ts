/**
 * Parses and formats a shell permission request's `message` field: the parts
 * of the command that caused the prompt and why, in the two-line shape
 * machines' guard writes (`Asked by:` followed by `Rule:` or `Reason:`).
 * Anything that doesn't fit that shape is kept as plain text rather than
 * dropped.
 */
import { redactSecrets } from "./redact.ts";
import type { AskedPart, AskedReason } from "./Schema.ts";

const askedByLine = /^Asked by:\s*(.+)$/;
const detailLine = /^(Rule|Reason):\s*(.+)$/;

/**
 * Parses a shell request's `message` into structured parts, keeping any lines
 * that don't fit the two-line `Asked by:` + `Rule:` / `Reason:` shape as plain
 * text. Returns `undefined` when the message is missing or blank.
 */
export const parseAskedBy = (
  message: string | null | undefined,
): AskedReason | undefined => {
  if (message == null) return undefined;

  const trimmed = message.replaceAll("\r\n", "\n").trim();

  if (trimmed === "") return undefined;

  const lines = trimmed.split("\n");
  const parts: Array<AskedPart> = [];
  const leftover: Array<string> = [];

  for (let index = 0; index < lines.length;) {
    const line = lines[index]?.trim() ?? "";

    if (line === "") {
      index += 1;
      continue;
    }

    const asked = askedByLine.exec(line);
    const next = lines[index + 1]?.trim();
    const detail = next === undefined ? null : detailLine.exec(next);

    if (asked !== null && detail !== null) {
      const part = asked[1]?.trim() ?? "";
      const kind = detail[1];
      const value = detail[2]?.trim() ?? "";

      if (part !== "" && value !== "") {
        parts.push(
          kind === "Rule" ? { part, rule: value } : { part, reason: value },
        );
        index += 2;
        continue;
      }
    }

    leftover.push(line);
    index += 1;
  }

  if (parts.length === 0 && leftover.length === 0) return undefined;

  return {
    parts,
    ...(leftover.length > 0 && { text: leftover.join("\n") }),
  };
};

/** Hides secrets in every part and any plain text of `askedBy`. */
export const redactAskedBy = (
  askedBy: AskedReason,
  hide: (text: string) => string = redactSecrets,
): AskedReason => ({
  parts: askedBy.parts.map((each) => ({
    part: hide(each.part),
    ...(each.rule !== undefined && { rule: hide(each.rule) }),
    ...(each.reason !== undefined && { reason: hide(each.reason) }),
  })),
  ...(askedBy.text !== undefined && { text: hide(askedBy.text) }),
});

/** Translates a `Rule:` pattern to plain words for the card when unambiguous, else leaves it out. */
export const plainRule = (rule: string): string | undefined =>
  rule.trim() === "*" ? "not on the allow list" : undefined;

/** The plain-words reason shown on a user-facing card for one part, or none when it's only a rule pattern. */
export const cardReasonOf = (part: AskedPart): string | undefined =>
  part.reason ?? (part.rule === undefined ? undefined : plainRule(part.rule));

/** Inline code span using enough backticks so any backticks inside stay literal. */
const codeSpan = (text: string) => {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/`+/g)].map((run) => run[0].length),
  );

  const ticks = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";

  return `${ticks}${pad}${text}${pad}${ticks}`;
};

const wakePartLine = (part: AskedPart) => {
  const why =
    part.rule !== undefined
      ? `rule ${codeSpan(part.rule)}`
      : part.reason !== undefined
        ? part.reason
        : undefined;

  return why === undefined
    ? codeSpan(part.part)
    : `${codeSpan(part.part)} (${why})`;
};

/** Formats `askedBy` for a coordinator's wake, before the whole command. */
export const formatWakeAskedBy = (askedBy: AskedReason): string => {
  if (askedBy.parts.length === 1 && askedBy.text === undefined) {
    const [only] = askedBy.parts;

    return only === undefined ? "" : `Asked because of: ${wakePartLine(only)}`;
  }

  if (askedBy.parts.length === 0 && askedBy.text !== undefined)
    return `Asked because of: ${askedBy.text}`;

  return [
    "Asked because of:",
    ...askedBy.parts.map((each) => `- ${wakePartLine(each)}`),
    ...(askedBy.text === undefined ? [] : [`- ${askedBy.text}`]),
  ].join("\n");
};
