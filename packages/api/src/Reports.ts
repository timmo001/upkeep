/**
 * Reports configured directly in Upkeep: structured code/GitHub/dependency/check
 * scanners and prompt-driven agent reports, their run entries, snapshot diffing
 * and validation. Shared between the server, worker, CLI and dashboard.
 */
import { Cron, Result, Schema } from "effect";

/** A report's URL slug, such as `hass-removal`. */
export const ReportId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
);

export type ReportId = typeof ReportId.Type;

/** A repository as `owner/name`. */
const ReportRepo = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));

/** Whether a report runs structured scanners or an OpenCode agent investigation. */
export const ReportKind = Schema.Literals(["structured", "agent"]);

export type ReportKind = typeof ReportKind.Type;

/** Tones used by structured report buckets, checks and notes. */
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

const CodeList = Schema.Struct({
  title: Schema.NonEmptyString,
  bucket: Schema.NonEmptyString,
  prefix: Schema.optionalKey(Schema.NonEmptyString),
  max: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  min: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
});

/** Static pattern, bucket and metric scan over one repository branch. */
export const CodeSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("code"),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  repository: ReportRepo,
  branch: Schema.NonEmptyString,
  include: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  exclude: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  patterns: Schema.Record(Schema.String, Schema.NonEmptyString),
  buckets: Schema.Array(Bucket).check(Schema.isMinLength(1)),
  groups: Schema.optionalKey(Schema.Array(Group)),
  allowed: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  metrics: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NonEmptyString),
  ),
  lists: Schema.optionalKey(Schema.Array(CodeList)),
});

export interface CodeSection extends Schema.Schema.Type<typeof CodeSection> {}

const DecideConfig = Schema.Struct({
  about: Schema.NonEmptyString,
  other: Schema.optionalKey(Schema.NonEmptyString),
  min: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
});

/** GitHub issue/PR search section with optional decision-model relevance filter. */
export const GithubSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("github"),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  query: Schema.NonEmptyString,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
  ),
  decide: Schema.optionalKey(DecideConfig),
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

/** Pattern assertions over specific files on one repository branch. */
export const ChecksSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("checks"),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  repository: ReportRepo,
  branch: Schema.NonEmptyString,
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

const DependencyList = Schema.Struct({
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  categories: Schema.Array(DependencyCategory).check(Schema.isMinLength(1)),
  prefixes: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  excludePrefixes: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  maxReads: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  excludeNotes: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  grouped: Schema.optionalKey(Schema.Boolean),
});

/** Dependency and blocker analysis over a `code` section's remaining files. */
export const DependenciesSection = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.Literal("dependencies"),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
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
  lists: Schema.optionalKey(Schema.Array(DependencyList)),
});

export interface DependenciesSection extends Schema.Schema.Type<
  typeof DependenciesSection
> {}

/** One section of a structured report. */
export const ReportSection = Schema.Union([
  CodeSection,
  GithubSection,
  ChecksSection,
  DependenciesSection,
]);

export type ReportSection = typeof ReportSection.Type;

/**
 * Where finished runs post a summary in the Plannotator Inbox, linking back
 * to Upkeep's `/reports/<id>` page. Enabled by default so every report reaches
 * both the dashboard and the Inbox.
 */
export const ReportInbox = Schema.Struct({
  enabled: Schema.Boolean,
  thread: Schema.optionalKey(Schema.NullOr(Schema.String)),
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface ReportInbox extends Schema.Schema.Type<typeof ReportInbox> {}

/** A configured report stored directly in Upkeep. */
export const ReportDefinition = Schema.Struct({
  id: ReportId,
  title: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.NullOr(Schema.String),
  kind: ReportKind,
  /** Five-field cron expression, or null for manual runs only. */
  schedule: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  inbox: ReportInbox,
  /** Repositories checked out for an agent report. */
  repos: Schema.Array(ReportRepo),
  /** Investigation instructions for an agent report. */
  prompt: Schema.NullOr(Schema.String),
  /** Optional model override (`provider/model#variant`) for agent or summary runs. */
  model: Schema.NullOr(Schema.String),
  /** Structured scanner sections when `kind` is `structured`. */
  sections: Schema.Array(ReportSection),
  /** Whether a structured report asks an agent for a short "What changed" summary. */
  summary: Schema.Boolean,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
});

export interface ReportDefinition extends Schema.Schema.Type<
  typeof ReportDefinition
> {}

/** Input to create a new report in Upkeep. */
export const ReportCreate = Schema.Struct({
  id: ReportId,
  title: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: ReportKind,
  schedule: Schema.optionalKey(Schema.NullOr(Schema.String)),
  enabled: Schema.optionalKey(Schema.Boolean),
  inbox: Schema.optionalKey(ReportInbox),
  repos: Schema.optionalKey(Schema.Array(ReportRepo)),
  prompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sections: Schema.optionalKey(Schema.Array(ReportSection)),
  summary: Schema.optionalKey(Schema.Boolean),
});

export interface ReportCreate extends Schema.Schema.Type<typeof ReportCreate> {}

/** Input to update an existing report in Upkeep. */
export const ReportUpdate = Schema.Struct({
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(ReportKind),
  schedule: Schema.optionalKey(Schema.NullOr(Schema.String)),
  enabled: Schema.optionalKey(Schema.Boolean),
  inbox: Schema.optionalKey(ReportInbox),
  repos: Schema.optionalKey(Schema.Array(ReportRepo)),
  prompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sections: Schema.optionalKey(Schema.Array(ReportSection)),
  summary: Schema.optionalKey(Schema.Boolean),
});

export interface ReportUpdate extends Schema.Schema.Type<typeof ReportUpdate> {}

/** One run's summary in a report's history list. */
export const ReportEntrySummary = Schema.Struct({
  id: Schema.String,
  reportId: ReportId,
  runId: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  headline: Schema.String,
  summary: Schema.NullOr(Schema.String),
  summaryModel: Schema.NullOr(Schema.String),
  inboxThread: Schema.NullOr(Schema.String),
  inboxMessage: Schema.NullOr(Schema.String),
});

export interface ReportEntrySummary extends Schema.Schema.Type<
  typeof ReportEntrySummary
> {}

/** A full saved report entry, including Markdown body and optional structured JSON data. */
export const ReportEntry = Schema.Struct({
  ...ReportEntrySummary.fields,
  markdown: Schema.String,
  /** JSON-encoded structured report payload for native dashboard rendering. */
  data: Schema.NullOr(Schema.String),
  /** JSON-encoded snapshot used to compute diffs on the next run. */
  snapshot: Schema.NullOr(Schema.String),
});

export interface ReportEntry extends Schema.Schema.Type<typeof ReportEntry> {}

/** One report as listed on `/reports` and by `reports`. */
export const ReportOverview = Schema.Struct({
  definition: ReportDefinition,
  latest: Schema.NullOr(ReportEntrySummary),
  /** Currently queued or running worker run ID for this report, if any. */
  activeRun: Schema.NullOr(Schema.String),
  runCount: Schema.Int,
});

export interface ReportOverview extends Schema.Schema.Type<
  typeof ReportOverview
> {}

/** One report's detail page (`/reports/:id`): definition, selected entry and history. */
export const ReportDetail = Schema.Struct({
  definition: ReportDefinition,
  entry: Schema.NullOr(ReportEntry),
  history: Schema.Array(ReportEntrySummary),
  activeRun: Schema.NullOr(Schema.String),
});

export interface ReportDetail extends Schema.Schema.Type<typeof ReportDetail> {}

/** Previous run state handed to a worker when starting a report run. */
export const WorkerReportLast = Schema.Struct({
  id: Schema.String,
  at: Schema.Finite,
  headline: Schema.String,
  markdown: Schema.String,
  snapshot: Schema.NullOr(Schema.String),
  inboxThread: Schema.NullOr(Schema.String),
  inboxMessage: Schema.NullOr(Schema.String),
});

export interface WorkerReportLast extends Schema.Schema.Type<
  typeof WorkerReportLast
> {}

/** Context the server hands a worker to execute one report run. */
export const WorkerReportContext = Schema.Struct({
  definition: ReportDefinition,
  last: Schema.NullOr(WorkerReportLast),
});

export interface WorkerReportContext extends Schema.Schema.Type<
  typeof WorkerReportContext
> {}

/** Payload a worker posts back to save a completed report entry. */
export const PutReportEntry = Schema.Struct({
  runId: Schema.String,
  at: Schema.Finite,
  headline: Schema.String,
  summary: Schema.NullOr(Schema.String),
  summaryModel: Schema.NullOr(Schema.String),
  markdown: Schema.String,
  data: Schema.NullOr(Schema.String),
  snapshot: Schema.NullOr(Schema.String),
  inboxThread: Schema.optionalKey(Schema.NullOr(Schema.String)),
  inboxMessage: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface PutReportEntry extends Schema.Schema.Type<
  typeof PutReportEntry
> {}

/** Repository checkout metadata recorded inside a structured report entry. */
export const StructuredCheckout = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  commit: Schema.String,
});

/** One scanned file in a `code` structured section result. */
export const StructuredCodeFile = Schema.Struct({
  path: Schema.String,
  bucket: Schema.String,
  group: Schema.String,
  allowed: Schema.Boolean,
  metrics: Schema.Record(Schema.String, Schema.Finite),
  pullRequests: Schema.Array(Schema.Int),
});

export const StructuredCodeResult = Schema.Struct({
  type: Schema.Literal("code"),
  section: CodeSection,
  checkout: StructuredCheckout,
  files: Schema.Array(StructuredCodeFile),
  counts: Schema.Record(Schema.String, Schema.Finite),
});

/** One PR or issue returned by a `github` structured section. */
export const StructuredGithubItem = Schema.Struct({
  kind: Schema.Literals(["pr", "issue"]),
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  repository: Schema.String,
  author: Schema.String,
  state: Schema.String,
  draft: Schema.Boolean,
  additions: Schema.optionalKey(Schema.Int),
  deletions: Schema.optionalKey(Schema.Int),
  updatedAt: Schema.String,
  mergedAt: Schema.optionalKey(Schema.String),
  files: Schema.Array(Schema.String),
  relevance: Schema.optionalKey(Schema.Finite),
});

export const StructuredGithubResult = Schema.Struct({
  type: Schema.Literal("github"),
  section: GithubSection,
  items: Schema.Array(StructuredGithubItem),
  dropped: Schema.Int,
});

export const StructuredCheckItem = Schema.Struct({
  title: Schema.String,
  file: Schema.String,
  finding: Schema.String,
  state: Schema.Literals(["active", "resolved", "missing"]),
  verdict: Schema.optionalKey(Schema.String),
  tone: Schema.optionalKey(ReportTone),
});

export const StructuredChecksResult = Schema.Struct({
  type: Schema.Literal("checks"),
  section: ChecksSection,
  checkout: StructuredCheckout,
  checks: Schema.Array(StructuredCheckItem),
});

export const StructuredDependencyFile = Schema.Struct({
  path: Schema.String,
  group: Schema.String,
  category: DependencyCategory,
  reads: Schema.Int,
  contexts: Schema.Array(Schema.String),
  uncovered: Schema.Array(Schema.String),
  children: Schema.Array(Schema.String),
  narrowable: Schema.Array(Schema.String),
  broad: Schema.Array(Schema.String),
  notes: Schema.Array(Schema.String),
  pullRequests: Schema.Array(Schema.Int),
});

export const StructuredBlocker = Schema.Struct({
  kind: Schema.Literals(["child", "helper"]),
  name: Schema.String,
  path: Schema.optionalKey(Schema.String),
  files: Schema.Int,
  sole: Schema.Int,
  soleGroups: Schema.Array(
    Schema.Struct({
      group: Schema.String,
      count: Schema.Int,
      of: Schema.Int,
    }),
  ),
});

export const StructuredDependenciesResult = Schema.Struct({
  type: Schema.Literal("dependencies"),
  section: DependenciesSection,
  checkout: StructuredCheckout,
  files: Schema.Array(StructuredDependencyFile),
  counts: Schema.Record(Schema.String, Schema.Finite),
  blockers: Schema.Array(StructuredBlocker),
  bindings: Schema.Record(Schema.String, Schema.Finite),
});

export const StructuredSectionResult = Schema.Union([
  StructuredCodeResult,
  StructuredGithubResult,
  StructuredChecksResult,
  StructuredDependenciesResult,
]);

export type StructuredSectionResult = Schema.Schema.Type<
  typeof StructuredSectionResult
>;

export const StructuredSectionChanges = Schema.Struct({
  counts: Schema.Record(
    Schema.String,
    Schema.Struct({ before: Schema.Finite, after: Schema.Finite }),
  ),
  added: Schema.Array(Schema.Struct({ key: Schema.String, to: Schema.String })),
  removed: Schema.Array(
    Schema.Struct({ key: Schema.String, from: Schema.String }),
  ),
  moved: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      from: Schema.String,
      to: Schema.String,
    }),
  ),
});

export interface StructuredSectionChanges extends Schema.Schema.Type<
  typeof StructuredSectionChanges
> {}

/** Versioned JSON payload stored in `report_entries.data` for structured reports. */
export const StructuredReportData = Schema.Struct({
  version: Schema.Literal(1),
  date: Schema.String,
  checkouts: Schema.Array(StructuredCheckout),
  results: Schema.Array(StructuredSectionResult),
  changes: Schema.optionalKey(
    Schema.Record(Schema.String, StructuredSectionChanges),
  ),
});

export interface StructuredReportData extends Schema.Schema.Type<
  typeof StructuredReportData
> {}

/** Validates a regex string, returning a human problem line when it won't compile. */
const regexProblem = (where: string, pattern: string): string | null => {
  try {
    new RegExp(pattern, "m");

    return null;
  } catch (error) {
    return `${where}: invalid regex (${error instanceof Error ? error.message : String(error)})`;
  }
};

/**
 * Validates cross-field rules on a report definition: cron syntax, required
 * prompt or sections for its kind, unique section IDs, regex compilation and
 * cross-section references. Returns every problem found.
 */
export const reportProblems = (
  report: Pick<ReportDefinition, "kind" | "schedule" | "prompt" | "sections">,
): ReadonlyArray<string> => {
  const problems: Array<string> = [];

  if (report.schedule !== null) {
    const trimmed = report.schedule.trim();

    if (trimmed === "" || Result.isFailure(Cron.parse(trimmed))) {
      problems.push(`schedule "${report.schedule}": invalid cron expression`);
    }
  }

  if (report.kind === "agent") {
    if (report.prompt === null || report.prompt.trim() === "") {
      problems.push("agent reports require a non-empty prompt");
    }

    return problems;
  }

  if (report.sections.length === 0) {
    problems.push("structured reports require at least one section");

    return problems;
  }

  const ids = new Set<string>();
  const codeSections = new Map<string, CodeSection>();

  for (const section of report.sections) {
    if (ids.has(section.id)) {
      problems.push(`duplicate section id "${section.id}"`);
    }

    ids.add(section.id);

    if (section.type === "code") codeSections.set(section.id, section);
  }

  for (const section of report.sections) {
    switch (section.type) {
      case "code": {
        const patterns = new Set(Object.keys(section.patterns));
        const buckets = new Set<string>();
        const metrics = new Set(Object.keys(section.metrics ?? {}));

        for (const [name, pattern] of Object.entries(section.patterns)) {
          const problem = regexProblem(
            `section "${section.id}" pattern "${name}"`,
            pattern,
          );

          if (problem !== null) problems.push(problem);
        }

        for (const [name, pattern] of Object.entries(section.metrics ?? {})) {
          const problem = regexProblem(
            `section "${section.id}" metric "${name}"`,
            pattern,
          );

          if (problem !== null) problems.push(problem);
        }

        for (const bucket of section.buckets) {
          if (buckets.has(bucket.id)) {
            problems.push(
              `section "${section.id}": duplicate bucket id "${bucket.id}"`,
            );
          }

          buckets.add(bucket.id);

          for (const name of [...(bucket.has ?? []), ...(bucket.lacks ?? [])]) {
            if (!patterns.has(name)) {
              problems.push(
                `section "${section.id}" bucket "${bucket.id}": unknown pattern "${name}"`,
              );
            }
          }
        }

        for (const list of section.lists ?? []) {
          if (!buckets.has(list.bucket)) {
            problems.push(
              `section "${section.id}" list "${list.title}": unknown bucket "${list.bucket}"`,
            );
          }

          for (const metric of [
            ...Object.keys(list.max ?? {}),
            ...Object.keys(list.min ?? {}),
          ]) {
            if (!metrics.has(metric)) {
              problems.push(
                `section "${section.id}" list "${list.title}": unknown metric "${metric}"`,
              );
            }
          }
        }

        break;
      }

      case "github": {
        if (
          section.filesFor !== undefined &&
          !codeSections.has(section.filesFor)
        ) {
          problems.push(
            `section "${section.id}": filesFor references unknown code section "${section.filesFor}"`,
          );
        }

        break;
      }

      case "checks": {
        for (const check of section.checks) {
          const problem = regexProblem(
            `section "${section.id}" check "${check.title}"`,
            check.pattern,
          );

          if (problem !== null) problems.push(problem);
        }

        break;
      }

      case "dependencies": {
        const source = codeSections.get(section.of);

        if (source === undefined) {
          problems.push(
            `section "${section.id}": "of" references unknown code section "${section.of}"`,
          );
        } else {
          const sourceBuckets = new Set(source.buckets.map((b) => b.id));

          for (const bucket of section.buckets) {
            if (!sourceBuckets.has(bucket)) {
              problems.push(
                `section "${section.id}": unknown bucket "${bucket}" in code section "${section.of}"`,
              );
            }
          }
        }

        for (const pattern of section.containers?.patterns ?? []) {
          const problem = regexProblem(
            `section "${section.id}" container pattern`,
            pattern,
          );

          if (problem !== null) problems.push(problem);
        }

        const noteIds = new Set<string>();

        for (const note of section.notes ?? []) {
          if (noteIds.has(note.id)) {
            problems.push(
              `section "${section.id}": duplicate note id "${note.id}"`,
            );
          }

          noteIds.add(note.id);

          const problem = regexProblem(
            `section "${section.id}" note "${note.id}"`,
            note.pattern,
          );

          if (problem !== null) problems.push(problem);
        }

        for (const prereq of section.prerequisites ?? []) {
          if (prereq.note !== undefined && !noteIds.has(prereq.note)) {
            problems.push(
              `section "${section.id}" prerequisite "${prereq.title}": unknown note "${prereq.note}"`,
            );
          }
        }

        for (const list of section.lists ?? []) {
          for (const note of list.excludeNotes ?? []) {
            if (!noteIds.has(note)) {
              problems.push(
                `section "${section.id}" list "${list.title}": unknown note "${note}"`,
              );
            }
          }
        }

        break;
      }
    }
  }

  return problems;
};
