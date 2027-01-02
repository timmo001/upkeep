/**
 * Reading `git push --porcelain`, a pure module. Git prints one line per ref,
 * `<flag> TAB <from>:<to> TAB <summary> (<reason>)`, and a push that fails
 * before any ref (no access, no such repository) prints only to stderr, so
 * `reasonOf` reads that text too. Lines it doesn't know are ignored.
 */

import { withFault } from "./faults.ts";

/** Why a push didn't land, as the step needs to tell them apart. */
export type Reason = "moved" | "protected" | "denied" | "other";

export type RefResult =
  | { readonly ref: string; readonly ok: true }
  | {
      readonly ref: string;
      readonly ok: false;
      /** `atomic` is the collateral of another ref's failure in an atomic push. */
      readonly reason: Reason | "atomic";
      readonly message: string;
    };

const refLine = /^([ +\-*!=])\t([^\t]*)\t(.*)$/;

/** What a rejection's text says went wrong. */
export const reasonOf = (text: string): Reason | "atomic" => {
  if (/atomic push (failed|failure)/i.test(text)) return "atomic";

  if (/stale info|non-fast-forward|fetch first|already exists/i.test(text))
    return "moved";

  if (/protected|GH00\d|GH013|hook declined|rulesets?/i.test(text))
    return "protected";

  if (
    /\b40[13]\b|denied|authentication failed|could not read (username|password)|permission to|forbidden/i.test(
      text,
    )
  )
    return "denied";

  return "other";
};

/** The result of each ref in a push's porcelain output, in order. */
export const parse = (output: string): ReadonlyArray<RefResult> =>
  output.split(/\r?\n/).flatMap((text): Array<RefResult> => {
    const match = refLine.exec(text);

    if (match === null) return [];

    const flag = match[1] ?? "";
    const spec = match[2] ?? "";
    const summary = (match[3] ?? "").trim();
    const ref = spec.slice(spec.indexOf(":") + 1);

    if (flag !== "!") return [{ ref, ok: true }];

    return [{ ref, ok: false, reason: reasonOf(summary), message: summary }];
  });

/**
 * Why a push failed: the first ref with a reason of its own, else what the
 * text around it says. `text` is the push's stderr.
 */
export const failureOf = (refs: ReadonlyArray<RefResult>, text: string) => {
  for (const each of refs)
    if (!each.ok && each.reason !== "atomic")
      return { reason: each.reason, message: each.message };

  const message = withFault(text, text.trim().slice(-500));
  const reason = reasonOf(text);

  return { reason: reason === "atomic" ? "other" : reason, message } as const;
};
