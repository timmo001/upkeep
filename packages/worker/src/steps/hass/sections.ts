/**
 * The sections of the `hass-scan` step, lifted from `pre-rebuild`'s report
 * settings (the part of `@upkeep/api`'s `Reports` the scanner used): a static
 * pattern, bucket and metric scan over the checkout, pattern assertions over
 * named files, dependency and blocker analysis over a code section's
 * remaining files, and a GitHub issue and pull request search that keeps
 * every hit. The repository and ref come from the step, not the section.
 */
import { Schema } from "effect";

/** Tones used by buckets, checks and notes. */
export const ReportTone = Schema.Literals(["good", "warn", "bad", "neutral"]);

export type ReportTone = typeof ReportTone.Type;

const Bucket = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  tone: Schema.optionalKey(ReportTone),
  has: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  lacks: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

const Group = Schema.Struct({
  prefix: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
});

/** Static pattern, bucket and metric scan over the checkout. */
export const CodeSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("code"),
  title: Schema.NonEmptyString,
  include: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  exclude: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  patterns: Schema.Record(Schema.String, Schema.NonEmptyString),
  buckets: Schema.Array(Bucket).check(Schema.isMinLength(1)),
  groups: Schema.optionalKey(Schema.Array(Group)),
  allowed: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  metrics: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NonEmptyString),
  ),
});

export interface CodeSection extends Schema.Schema.Type<typeof CodeSection> {}

/** GitHub issue and pull request search; every hit is kept. */
export const GithubSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("github"),
  title: Schema.NonEmptyString,
  query: Schema.NonEmptyString,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
  ),
  filesFor: Schema.optionalKey(Schema.NonEmptyString),
});

export interface GithubSection extends Schema.Schema.Type<
  typeof GithubSection
> {}

const CheckRule = Schema.Struct({
  title: Schema.NonEmptyString,
  file: Schema.NonEmptyString,
  pattern: Schema.NonEmptyString,
  expect: Schema.Literals(["match", "no-match"]),
  finding: Schema.NonEmptyString,
  verdict: Schema.optionalKey(Schema.NonEmptyString),
  tone: Schema.optionalKey(ReportTone),
});

/** Pattern assertions over specific files in the checkout. */
export const ChecksSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("checks"),
  title: Schema.NonEmptyString,
  checks: Schema.Array(CheckRule).check(Schema.isMinLength(1)),
});

export interface ChecksSection extends Schema.Schema.Type<
  typeof ChecksSection
> {}

export const DependencyCategory = Schema.Literals([
  "ready",
  "unused",
  "helper",
  "child",
  "other",
  "pr",
  "container",
]);

export type DependencyCategory = typeof DependencyCategory.Type;

export const dependencyCategories: ReadonlyArray<DependencyCategory> = [
  "ready",
  "unused",
  "helper",
  "child",
  "other",
  "pr",
  "container",
];

const DependencyNote = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  pattern: Schema.NonEmptyString,
  tone: Schema.optionalKey(ReportTone),
});

const DependencyPrerequisite = Schema.Struct({
  title: Schema.NonEmptyString,
  text: Schema.NonEmptyString,
  blockers: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  bindings: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  category: Schema.optionalKey(DependencyCategory),
  note: Schema.optionalKey(Schema.NonEmptyString),
});

/** Dependency and blocker analysis over a `code` section's remaining files. */
export const DependenciesSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("dependencies"),
  title: Schema.NonEmptyString,
  of: Schema.NonEmptyString,
  buckets: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  property: Schema.NonEmptyString,
  broadType: Schema.NonEmptyString,
  contexts: Schema.Record(
    Schema.String,
    Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  ),
  narrowable: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  ignoreHelpers: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  containers: Schema.optionalKey(
    Schema.Struct({
      paths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      patterns: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    }),
  ),
  notes: Schema.optionalKey(Schema.Array(DependencyNote)),
  prerequisites: Schema.optionalKey(Schema.Array(DependencyPrerequisite)),
});

export interface DependenciesSection extends Schema.Schema.Type<
  typeof DependenciesSection
> {}

/** One section of a scan. */
export const Section = Schema.Union([
  CodeSection,
  GithubSection,
  ChecksSection,
  DependenciesSection,
]);

export type Section = typeof Section.Type;
