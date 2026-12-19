/**
 * How a release comparison is numbered and told apart, a pure module: a
 * canonical form for values, the SHA-256 of it (`evidenceId`) and the
 * highest of some impacts. The hashes match what `dot git releases` made, so
 * ones recorded from it still hold. `comparisonHash` is what `release.due`
 * is told once for: the release-relevant evidence of a comparison, which
 * doesn't change when only a quiet change lands.
 */
import { createHash } from "node:crypto";
import { Predicate, type Schema } from "effect";
import type { Impact } from "./Schema.ts";

/**
 * A JSON value, where an object's optional field can be left out or
 * undefined, as the schemas' types have them.
 */
export type Evidence =
  | Schema.Json
  | undefined
  | ReadonlyArray<Evidence>
  | { readonly [key: string]: Evidence };

/** A value written out the same way every time: object keys in order. */
export const canonical = (value: Evidence): string => {
  if (value === undefined) return "undefined";

  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;

  if (Predicate.isObject(value))
    return `{${Object.entries(value)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;

  return JSON.stringify(value);
};

/** A value's identity: the SHA-256 of its canonical form. */
export const evidenceId = (value: Evidence) =>
  createHash("sha256").update(canonical(value)).digest("hex");

const impacts: ReadonlyArray<Impact> = ["none", "patch", "minor", "major"];

/** Whether `impact` is at least `minimum`. */
export const atLeast = (impact: Impact, minimum: Impact) =>
  impacts.indexOf(impact) >= impacts.indexOf(minimum);

/** The highest of some impacts, or `none`. */
export const highestImpact = (all: ReadonlyArray<Impact>): Impact =>
  all.reduce<Impact>(
    (highest, impact) => (atLeast(highest, impact) ? highest : impact),
    "none",
  );

export interface Comparison {
  readonly repo: string;
  readonly branch: string;
  readonly releaseCommit: string | null;
  readonly policyId: string;
  readonly findings: ReadonlyArray<{
    readonly id: string;
    readonly automaticImpact: Impact;
  }>;
}

/**
 * The identity of a comparison's release-relevant evidence: the repository,
 * branch, release and policy, and the changes that matter, in any order. A
 * change that is quiet leaves it as it was, and a new one that matters moves
 * it.
 */
export const comparisonHash = (comparison: Comparison) =>
  evidenceId([
    comparison.repo,
    comparison.branch,
    comparison.releaseCommit,
    comparison.policyId,
    comparison.findings
      .filter((finding) => finding.automaticImpact !== "none")
      .map((finding) => [finding.id, finding.automaticImpact])
      .toSorted(([a = ""], [b = ""]) => a.localeCompare(b)),
  ]);

/** The impact a comparison's changes add up to: the highest of them. */
export const impactOf = (comparison: Comparison) =>
  highestImpact(comparison.findings.map((finding) => finding.automaticImpact));
