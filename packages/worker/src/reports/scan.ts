/**
 * Structured report scanners: static code/pattern/bucket/metric scans, Lit
 * dependency/blocker analysis, GitHub search with decision-model relevance
 * filtering, file checks, snapshot diffing and Markdown/JSON output for both
 * Upkeep's Reports dashboard and Plannotator Inbox summaries.
 */
import { Graphql } from "@timmo001/effect-gh";
import { Reports } from "@upkeep/api";
import { Effect, FileSystem, Path, Schema } from "effect";
import { Decision, DecisionModel } from "effect/ai";
import * as Decisions from "../Decisions";
import * as RunLog from "../RunLog";
import type * as Settings from "../settings";

const OTHER_GROUP = "Other";
const KEYWORDS = new Set(["if", "for", "while", "switch", "return", "super"]);
const PAGE_SIZE = 50;
const DEFAULT_LIMIT = 100;
const BODY_LIMIT = 2000;
const DEFAULT_OTHER = "a feature, fix, layout or any other change";

/** One checked-out repository branch scanned by a structured report. */
export interface ReportCheckout {
  readonly repository: string;
  readonly branch: string;
  readonly path: string;
  readonly commit: string;
}

export interface CodeFile {
  readonly path: string;
  readonly bucket: string;
  readonly group: string;
  readonly allowed: boolean;
  readonly metrics: Readonly<Record<string, number>>;
  readonly pullRequests: ReadonlyArray<number>;
}

export interface CodeResult {
  readonly type: "code";
  readonly section: Reports.CodeSection;
  readonly checkout: Omit<ReportCheckout, "path">;
  readonly files: ReadonlyArray<CodeFile>;
  readonly counts: Readonly<Record<string, number>>;
}

export interface GithubItem {
  readonly kind: "pr" | "issue";
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly repository: string;
  readonly author: string;
  readonly state: string;
  readonly draft: boolean;
  readonly additions: number | undefined;
  readonly deletions: number | undefined;
  readonly updatedAt: string;
  readonly mergedAt: string | undefined;
  readonly files: ReadonlyArray<string>;
  readonly relevance: number | undefined;
}

export interface GithubResult {
  readonly type: "github";
  readonly section: Reports.GithubSection;
  readonly items: ReadonlyArray<GithubItem>;
  readonly dropped: number;
}

export type CheckState = "active" | "resolved" | "missing";

export interface ChecksResult {
  readonly type: "checks";
  readonly section: Reports.ChecksSection;
  readonly checkout: Omit<ReportCheckout, "path">;
  readonly checks: ReadonlyArray<{
    readonly title: string;
    readonly file: string;
    readonly finding: string;
    readonly state: CheckState;
    readonly verdict: string | undefined;
    readonly tone: Reports.ReportTone | undefined;
  }>;
}

export interface DependencyFile {
  readonly path: string;
  readonly group: string;
  readonly category: Reports.DependencyCategory;
  readonly reads: number;
  readonly contexts: ReadonlyArray<string>;
  readonly uncovered: ReadonlyArray<string>;
  readonly children: ReadonlyArray<string>;
  readonly narrowable: ReadonlyArray<string>;
  readonly broad: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
  readonly pullRequests: ReadonlyArray<number>;
}

export interface Blocker {
  readonly kind: "child" | "helper";
  readonly name: string;
  readonly path: string | undefined;
  readonly files: number;
  readonly sole: number;
  readonly soleGroups: ReadonlyArray<{
    readonly group: string;
    readonly count: number;
    readonly of: number;
  }>;
}

export interface DependenciesResult {
  readonly type: "dependencies";
  readonly section: Reports.DependenciesSection;
  readonly checkout: Omit<ReportCheckout, "path">;
  readonly files: ReadonlyArray<DependencyFile>;
  readonly counts: Readonly<Record<string, number>>;
  readonly blockers: ReadonlyArray<Blocker>;
  readonly bindings: Readonly<Record<string, number>>;
}

export type SectionResult =
  CodeResult | GithubResult | ChecksResult | DependenciesResult;

export const SectionSnapshot = Schema.Struct({
  counts: Schema.Record(Schema.String, Schema.Finite),
  items: Schema.Record(Schema.String, Schema.String),
});

export interface SectionSnapshot extends Schema.Schema.Type<
  typeof SectionSnapshot
> {}

export const RunSnapshot = Schema.Struct({
  at: Schema.String,
  sections: Schema.Record(Schema.String, SectionSnapshot),
});

export interface RunSnapshot extends Schema.Schema.Type<typeof RunSnapshot> {}

export interface SectionChanges {
  readonly counts: Readonly<
    Record<string, { readonly before: number; readonly after: number }>
  >;
  readonly added: ReadonlyArray<{ readonly key: string; readonly to: string }>;
  readonly removed: ReadonlyArray<{
    readonly key: string;
    readonly from: string;
  }>;
  readonly moved: ReadonlyArray<{
    readonly key: string;
    readonly from: string;
    readonly to: string;
  }>;
}

export type RunChanges = Readonly<Record<string, SectionChanges>> | undefined;

/** JSON payload persisted in `report_entries.data` for native dashboard rendering. */
export interface StructuredReportData {
  readonly version: 1;
  readonly date: string;
  readonly checkouts: ReadonlyArray<Omit<ReportCheckout, "path">>;
  readonly results: ReadonlyArray<SectionResult>;
  readonly changes: RunChanges;
}

const unique = <A>(values: Iterable<A>) => [...new Set(values)];

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const captures = (regex: RegExp, text: string) =>
  [...text.matchAll(regex)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );

/** Files under `cwd` matching any `include` glob and no `exclude` glob, sorted. */
export const globFiles = (
  cwd: string,
  include: ReadonlyArray<string>,
  exclude: ReadonlyArray<string>,
) =>
  Effect.promise(async () => {
    const excluded = exclude.map((pattern) => new Bun.Glob(pattern));
    const found = new Set<string>();

    for (const pattern of include) {
      for await (const file of new Bun.Glob(pattern).scan({ cwd })) {
        if (!excluded.some((glob) => glob.match(file))) found.add(file);
      }
    }

    return [...found].toSorted();
  });

/** Scan a checkout: test patterns, classify into first matching bucket, count metrics. */
export const runCodeSection = Effect.fn("reports.code")(function* (
  section: Reports.CodeSection,
  checkout: ReportCheckout,
  pullRequestsByPath: ReadonlyMap<string, ReadonlyArray<number>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const patterns = Object.entries(section.patterns).map(
    ([name, source]) => [name, new RegExp(source, "m")] as const,
  );

  const metrics = Object.entries(section.metrics ?? {}).map(
    ([name, source]) => [name, new RegExp(source, "gm")] as const,
  );

  const allowed = new Set(section.allowed ?? []);

  const paths = yield* globFiles(
    checkout.path,
    section.include,
    section.exclude ?? [],
  );

  const files = yield* Effect.forEach(
    paths,
    (file) =>
      fs.readFileString(path.join(checkout.path, file)).pipe(
        Effect.map((text): CodeFile | undefined => {
          const matched = new Set(
            patterns.flatMap(([name, regex]) =>
              regex.test(text) ? [name] : [],
            ),
          );

          const bucket = section.buckets.find(
            (candidate) =>
              (candidate.has ?? []).every((name) => matched.has(name)) &&
              (candidate.lacks ?? []).every((name) => !matched.has(name)),
          );

          if (bucket === undefined) return undefined;

          return {
            path: file,
            bucket: bucket.id,
            group:
              section.groups?.find((group) => file.startsWith(group.prefix))
                ?.label ?? OTHER_GROUP,
            allowed: allowed.has(file),
            metrics: Object.fromEntries(
              metrics.map(([name, regex]) => [
                name,
                text.match(regex)?.length ?? 0,
              ]),
            ),
            pullRequests: pullRequestsByPath.get(file) ?? [],
          };
        }),
      ),
    { concurrency: 32 },
  );

  const kept = files.filter((file) => file !== undefined);

  return {
    type: "code",
    section,
    checkout: {
      repository: checkout.repository,
      branch: checkout.branch,
      commit: checkout.commit,
    },
    files: kept,
    counts: Object.fromEntries(
      section.buckets.map((bucket) => [
        bucket.id,
        kept.filter((file) => file.bucket === bucket.id).length,
      ]),
    ),
  } satisfies CodeResult;
});

/** Test each check's pattern against its file (`active`, `resolved`, or `missing`). */
export const runChecksSection = Effect.fn("reports.checks")(function* (
  section: Reports.ChecksSection,
  checkout: ReportCheckout,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const checks = yield* Effect.forEach(section.checks, (check) =>
    Effect.gen(function* () {
      const target = path.join(checkout.path, check.file);
      const exists = yield* fs.exists(target);

      const state: CheckState = exists
        ? new RegExp(check.pattern, "m").test(
            yield* fs.readFileString(target),
          ) ===
          (check.expect === "match")
          ? "active"
          : "resolved"
        : "missing";

      return {
        title: check.title,
        file: check.file,
        finding: check.finding,
        state,
        verdict: check.verdict,
        tone: check.tone,
      };
    }),
  );

  return {
    type: "checks",
    section,
    checkout: {
      repository: checkout.repository,
      branch: checkout.branch,
      commit: checkout.commit,
    },
    checks,
  } satisfies ChecksResult;
});

interface HelperDefinition {
  readonly path: string;
  readonly broad: boolean;
  readonly contexts: ReadonlyArray<string> | undefined;
  readonly passes: boolean;
}

const patternsFor = (property: string, type: string) => {
  const p = escapeRegex(property);

  return {
    reads: new RegExp(`this\\.${p}\\b`, "g"),
    members: new RegExp(`this\\.${p}!?\\.(\\w+)`, "g"),
    calls: new RegExp(
      `\\b([A-Za-z_$][\\w$]*)\\(\\s*(?:[^()]*?,\\s*)?this\\.${p}!?\\s*[,)]`,
      "g",
    ),
    children: new RegExp(
      `<([a-z][\\w-]*-[\\w-]*)\\b(?:(?!<[a-z]).)*?\\.${p}=\\$\\{\\s*this\\.${p}\\s*\\}`,
      "gs",
    ),
    elements: /@customElement\("([^"]+)"\)/g,
    definitions:
      /export (?:const|async function|function) ([\w$]+)\s*(?:=\s*(?:async\s*)?(?:<[^>]*>)?\s*\(|<[^>]*>\s*\(|\()([^)]*?)\)/gs,
    parameter: new RegExp(
      `\\b${p}\\s*\\??:\\s*([\\w<>\\[\\]|" ,]+?)\\s*(?:[,=]|$)`,
    ),
    bodyMembers: new RegExp(`\\b${p}!?\\s*\\.(\\w+)`, "g"),
    passes: new RegExp(`\\(\\s*(?:[^()]*?,\\s*)?${p}\\s*[,)]`),
    type: type.trim(),
  };
};

const contextsOf = (
  members: ReadonlyArray<string>,
  contextByMember: ReadonlyMap<string, string>,
) => {
  const covered = members.flatMap((member) => {
    const context = contextByMember.get(member);

    return context === undefined ? [] : [context];
  });

  return {
    contexts: unique(covered).toSorted(),
    uncovered: unique(
      members.filter((member) => !contextByMember.has(member)),
    ).toSorted(),
  };
};

const helperDefinitions = (
  file: string,
  text: string,
  patterns: ReturnType<typeof patternsFor>,
  contextByMember: ReadonlyMap<string, string>,
): Array<readonly [string, HelperDefinition]> =>
  [...text.matchAll(patterns.definitions)].flatMap((match) => {
    const [, name, params] = match;
    const parameter = params?.match(patterns.parameter)?.[1];

    if (name === undefined || name === "" || parameter === undefined) return [];

    const rest = text.slice((match.index ?? 0) + match[0].length);
    const next = rest.search(/\nexport /);
    const body = next === -1 ? rest : rest.slice(0, next);

    const { contexts, uncovered } = contextsOf(
      captures(patterns.bodyMembers, body),
      contextByMember,
    );

    return [
      [
        name,
        {
          path: file,
          broad: parameter.trim() === patterns.type,
          contexts: uncovered.length > 0 ? undefined : contexts,
          passes: patterns.passes.test(body),
        },
      ] as const,
    ];
  });

const isContainer = (
  section: Reports.DependenciesSection,
  globs: ReadonlyArray<InstanceType<typeof Bun.Glob>>,
  file: string,
  text: string,
) =>
  globs.some((glob) => glob.match(file)) ||
  (section.containers?.patterns ?? []).some((pattern) =>
    new RegExp(pattern, "m").test(text),
  );

/** Classify what keeps each remaining file on `property` and rank blockers. */
export const runDependenciesSection = Effect.fn("reports.dependencies")(
  function* (
    section: Reports.DependenciesSection,
    code: CodeResult,
    checkoutPath: string,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const patterns = patternsFor(section.property, section.broadType);

    const contextByMember = new Map(
      Object.entries(section.contexts).flatMap(([context, members]) =>
        members.map((member) => [member, context] as const),
      ),
    );

    const narrowable = new Set(section.narrowable ?? []);
    const ignored = new Set(section.ignoreHelpers ?? []);
    const allowed = new Set(code.section.allowed ?? []);
    const holding = new Set(section.buckets);

    const containerGlobs = (section.containers?.paths ?? []).map(
      (pattern) => new Bun.Glob(pattern),
    );

    const notes = (section.notes ?? []).map(
      (note) => [note.id, new RegExp(note.pattern, "m")] as const,
    );

    const paths = yield* globFiles(
      checkoutPath,
      code.section.include,
      code.section.exclude ?? [],
    );

    const texts = new Map(
      yield* Effect.forEach(
        paths,
        (file) =>
          fs
            .readFileString(path.join(checkoutPath, file))
            .pipe(Effect.map((text) => [file, text] as const)),
        { concurrency: 32 },
      ),
    );

    const elements = new Map<string, string>();
    const helpers = new Map<string, HelperDefinition>();

    for (const [file, text] of texts) {
      for (const tag of captures(patterns.elements, text))
        elements.set(tag, file);

      for (const [name, definition] of helperDefinitions(
        file,
        text,
        patterns,
        contextByMember,
      )) {
        if (!helpers.has(name)) helpers.set(name, definition);
      }
    }

    const reads = (file: string) =>
      (texts.get(file) ?? "").match(patterns.reads)?.length ?? 0;

    const holdingPaths = new Set(
      code.files
        .filter((file) => holding.has(file.bucket))
        .map((file) => file.path),
    );

    const childBlocks = (tag: string) => {
      const target = elements.get(tag);

      return (
        target !== undefined && holdingPaths.has(target) && reads(target) > 0
      );
    };

    const files = code.files
      .filter((file) => holding.has(file.bucket))
      .map((file): DependencyFile => {
        const text = texts.get(file.path) ?? "";
        const count = reads(file.path);

        const { contexts, uncovered } = contextsOf(
          captures(patterns.members, text),
          contextByMember,
        );

        const called = unique(captures(patterns.calls, text)).filter(
          (name) => !KEYWORDS.has(name) && !ignored.has(name),
        );

        const isNarrowable = (name: string) => {
          const definition = helpers.get(name);

          return (
            definition !== undefined &&
            definition.broad &&
            !definition.passes &&
            definition.contexts !== undefined &&
            definition.contexts.every((context) => narrowable.has(context))
          );
        };

        const blocking = called.filter((name) => {
          const definition = helpers.get(name);

          return definition === undefined || definition.broad;
        });

        const children = unique(captures(patterns.children, text))
          .filter(childBlocks)
          .toSorted();

        const narrow = blocking.filter(isNarrowable).toSorted();

        const broad = blocking.filter((name) => !isNarrowable(name)).toSorted();

        const category: Reports.DependencyCategory =
          allowed.has(file.path) ||
          isContainer(section, containerGlobs, file.path, text)
            ? "container"
            : file.pullRequests.length > 0
              ? "pr"
              : count === 0
                ? "unused"
                : children.length > 0
                  ? "child"
                  : broad.length > 0 || uncovered.length > 0
                    ? "other"
                    : narrow.length > 0
                      ? "helper"
                      : "ready";

        return {
          path: file.path,
          group: file.group,
          category,
          reads: count,
          contexts,
          uncovered,
          children,
          narrowable: narrow,
          broad,
          notes: notes.flatMap(([id, regex]) => (regex.test(text) ? [id] : [])),
          pullRequests: file.pullRequests,
        };
      });

    const remaining = files.filter(
      (file) => file.category !== "container" && file.category !== "pr",
    );

    const groupTotals = new Map<string, number>();

    for (const file of remaining) {
      groupTotals.set(file.group, (groupTotals.get(file.group) ?? 0) + 1);
    }

    const tally = new Map<
      string,
      {
        kind: Blocker["kind"];
        files: number;
        sole: number;
        groups: Map<string, number>;
      }
    >();

    for (const file of remaining) {
      const names = [
        ...file.children.map((name) => ["child", name] as const),
        ...[...file.narrowable, ...file.broad].map(
          (name) => ["helper", name] as const,
        ),
      ];

      const sole = names.length === 1 && file.uncovered.length === 0;

      for (const [kind, name] of names) {
        const entry = tally.get(name) ?? {
          kind,
          files: 0,
          sole: 0,
          groups: new Map<string, number>(),
        };

        entry.files += 1;

        if (sole) {
          entry.sole += 1;
          entry.groups.set(file.group, (entry.groups.get(file.group) ?? 0) + 1);
        }

        tally.set(name, entry);
      }
    }

    const blockers = [...tally.entries()]
      .map(([name, entry]): Blocker => ({
        kind: entry.kind,
        name,
        path:
          entry.kind === "child" ? elements.get(name) : helpers.get(name)?.path,
        files: entry.files,
        sole: entry.sole,
        soleGroups: [...entry.groups.entries()]
          .map(([group, count]) => ({
            group,
            count,
            of: groupTotals.get(group) ?? count,
          }))
          .toSorted((a, b) => b.count - a.count),
      }))
      .toSorted(
        (a, b) =>
          b.sole - a.sole || b.files - a.files || a.name.localeCompare(b.name),
      );

    const tags = unique(
      (section.prerequisites ?? []).flatMap((step) => step.bindings ?? []),
    );

    const bindings = Object.fromEntries(
      tags.map((tag) => {
        const regex = new RegExp(
          `<${escapeRegex(tag)}(?![\\w-])(?:(?!<[a-z]).)*?\\.${escapeRegex(section.property)}=`,
          "gs",
        );

        let total = 0;

        for (const text of texts.values())
          total += text.match(regex)?.length ?? 0;

        return [tag, total] as const;
      }),
    );

    return {
      type: "dependencies",
      section,
      checkout: code.checkout,
      files,
      counts: Object.fromEntries(
        Reports.dependencyCategories.map((category) => [
          category,
          files.filter((file) => file.category === category).length,
        ]),
      ),
      blockers,
      bindings,
    } satisfies DependenciesResult;
  },
);

const SearchNode = Schema.Struct({
  __typename: Schema.String,
  number: Schema.optionalKey(Schema.Int),
  title: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  isDraft: Schema.optionalKey(Schema.Boolean),
  additions: Schema.optionalKey(Schema.Int),
  deletions: Schema.optionalKey(Schema.Int),
  updatedAt: Schema.optionalKey(Schema.String),
  mergedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  author: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ login: Schema.String })),
  ),
  repository: Schema.optionalKey(
    Schema.Struct({ nameWithOwner: Schema.String }),
  ),
  files: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(Schema.Struct({ path: Schema.String })),
      }),
    ),
  ),
});

const SearchPage = Schema.Struct({
  search: Schema.Struct({
    issueCount: Schema.Int,
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.Array(Schema.NullOr(SearchNode)),
  }),
});

const sharedFields =
  "number title body url state updatedAt author { login } repository { nameWithOwner }";

const searchDocument = (withFiles: boolean) => `
query($q: String!, $first: Int!, $cursor: String) {
  search(query: $q, type: ISSUE, first: $first, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest { ${sharedFields} isDraft additions deletions mergedAt${withFiles ? " files(first: 100) { nodes { path } }" : ""} }
      ... on Issue { ${sharedFields} }
    }
  }
}`;

const RelevanceItem = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  body: Schema.String,
});

const AgentRelevance = Schema.Struct({
  probability: Schema.Number.check(
    Schema.isBetween({ minimum: 0, maximum: 1 }),
  ),
});

const judgeRelevance = Effect.fnUntraced(function* (
  item: typeof RelevanceItem.Type,
  about: string,
  other: string,
  model: Settings.DecisionModel,
  opencode: string,
) {
  if (model.provider !== "opencode") {
    const Relevance = Decision.make({
      input: Schema.Struct({ item: RelevanceItem }),
      decisions: {
        topic: Decision.classify({
          instructions: "What is `item` mainly about?",
          criteria: {
            relevant: about,
            other,
          },
        }),
      },
    });

    return yield* DecisionModel.DecisionModel.pipe(
      Effect.flatMap((decisions) =>
        decisions.decide(Relevance, { input: { item } }),
      ),
      Effect.map(({ answers }) => answers.topic.probabilities.relevant),
      Effect.provide(Decisions.layer(model)),
    );
  }

  const { probability } = yield* Decisions.decideByAgent({
    answer: AgentRelevance,
    prompt: [
      `Rate from 0 to 1 how likely this GitHub item is mainly about "${about}" rather than "${other}". Reply with only one line of JSON: {"probability": <number>}.`,
      "",
      JSON.stringify(item, null, 2),
    ].join("\n"),
    title: "Upkeep report relevance decision",
    model,
    opencode,
  });

  return probability;
});

/** Search GitHub for issues/PRs and optionally filter by decision model. */
export const runGithubSection = Effect.fn("reports.github")(function* (
  section: Reports.GithubSection,
  options: {
    readonly since: string;
    readonly decisionModel: Settings.DecisionModel | undefined;
    readonly opencode: string;
  },
) {
  const limit = section.limit ?? DEFAULT_LIMIT;
  const q = section.query.replaceAll("{since}", options.since.slice(0, 10));
  const nodes: Array<typeof SearchNode.Type> = [];
  let cursor: string | null = null;

  do {
    const page: typeof SearchPage.Type = yield* Graphql.query(
      searchDocument(section.filesFor !== undefined),
      {
        q,
        first: Math.min(PAGE_SIZE, limit - nodes.length),
        ...(cursor !== null && { cursor }),
      },
      SearchPage,
    );

    for (const node of page.search.nodes) {
      if (node !== null) nodes.push(node);
    }

    cursor = page.search.pageInfo.hasNextPage
      ? page.search.pageInfo.endCursor
      : null;
  } while (cursor !== null && nodes.length < limit);

  const found = nodes.flatMap((node): Array<GithubItem> =>
    node.number !== undefined &&
    node.title !== undefined &&
    node.url !== undefined
      ? [
          {
            kind: node.__typename === "PullRequest" ? "pr" : "issue",
            number: node.number,
            title: node.title,
            url: node.url,
            repository: node.repository?.nameWithOwner ?? "",
            author: node.author?.login ?? "ghost",
            state: node.state ?? "",
            draft: node.isDraft ?? false,
            additions: node.additions,
            deletions: node.deletions,
            updatedAt: node.updatedAt ?? "",
            mergedAt: node.mergedAt ?? undefined,
            files: node.files?.nodes.map((file) => file.path) ?? [],
            relevance: undefined,
          },
        ]
      : [],
  );

  const filter = section.decide;
  const model = options.decisionModel;

  if (filter === undefined || model === undefined) {
    return {
      type: "github",
      section,
      items: found,
      dropped: 0,
    } satisfies GithubResult;
  }

  const bodies = new Map(
    nodes.map((node) => [node.number, node.body?.slice(0, BODY_LIMIT) ?? ""]),
  );

  const judged = yield* Effect.forEach(
    found,
    (item) =>
      judgeRelevance(
        {
          kind: item.kind,
          title: item.title,
          body: bodies.get(item.number) ?? "",
        },
        filter.about,
        filter.other ?? DEFAULT_OTHER,
        model,
        options.opencode,
      ).pipe(
        Effect.map((relevance): GithubItem => ({ ...item, relevance })),
        Effect.catch((error) =>
          RunLog.warn(
            `Kept ${item.repository}#${item.number} without relevance check: ${String(error)}`,
          ).pipe(Effect.as(item)),
        ),
      ),
    { concurrency: 4 },
  );

  const min = filter.min ?? 0.5;

  const items = judged.filter(
    (item) => item.relevance === undefined || item.relevance >= min,
  );

  return {
    type: "github",
    section,
    items,
    dropped: judged.length - items.length,
  } satisfies GithubResult;
});

/** Snapshot one section result for diffing against the next run. */
export const sectionSnapshot = (result: SectionResult): SectionSnapshot => {
  switch (result.type) {
    case "code":
      return {
        counts: result.counts,
        items: Object.fromEntries(
          result.files.map((file) => [file.path, file.bucket]),
        ),
      };
    case "github":
      return {
        counts: { total: result.items.length },
        items: Object.fromEntries(
          result.items.map((item) => [`#${item.number}`, item.title]),
        ),
      };
    case "checks":
      return {
        counts: Object.fromEntries(
          (["active", "resolved", "missing"] as const).map((state) => [
            state,
            result.checks.filter((check) => check.state === state).length,
          ]),
        ),
        items: Object.fromEntries(
          result.checks.map((check) => [check.title, check.state]),
        ),
      };
    case "dependencies":
      return {
        counts: result.counts,
        items: Object.fromEntries(
          result.files.map((file) => [file.path, file.category]),
        ),
      };
  }
};

/** Diff this run's snapshot against the previous run's snapshot. */
export const compareRuns = (
  last: RunSnapshot | undefined,
  current: RunSnapshot,
): RunChanges => {
  if (last === undefined) return undefined;

  return Object.fromEntries(
    Object.entries(current.sections).map(([id, now]) => {
      const before = last.sections[id] ?? { counts: {}, items: {} };

      const counts = Object.fromEntries(
        [
          ...new Set([
            ...Object.keys(before.counts),
            ...Object.keys(now.counts),
          ]),
        ].flatMap((key) => {
          const change = {
            before: before.counts[key] ?? 0,
            after: now.counts[key] ?? 0,
          };

          return change.before === change.after ? [] : [[key, change] as const];
        }),
      );

      const added = Object.entries(now.items)
        .filter(([key]) => !(key in before.items))
        .map(([key, to]) => ({ key, to }));

      const removed = Object.entries(before.items)
        .filter(([key]) => !(key in now.items))
        .map(([key, from]) => ({ key, from }));

      const moved = Object.entries(now.items).flatMap(([key, to]) => {
        const from = before.items[key];

        return from !== undefined && from !== to ? [{ key, from, to }] : [];
      });

      return [id, { counts, added, removed, moved }] as const;
    }),
  );
};

const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

const plural = (count: number, word: string, many = `${word}s`) =>
  `${count} ${count === 1 ? word : many}`;

const depLabels: Readonly<Record<Reports.DependencyCategory, string>> = {
  ready: "Ready now",
  unused: "Never read",
  helper: "Narrow helpers first",
  child: "Blocked by a child",
  other: "Broader work",
  pr: "In an open PR",
  container: "Keeps property",
};

/** Concise one-line headline across all sections of a structured run. */
export const headline = (
  results: ReadonlyArray<SectionResult>,
  changes: RunChanges,
) =>
  results
    .map((result) => {
      const change = changes?.[result.section.id];

      switch (result.type) {
        case "code":
          return result.section.buckets
            .map((bucket) => {
              const count = result.counts[bucket.id] ?? 0;
              const moved = change?.counts[bucket.id];

              return `${bucket.label.toLowerCase()} ${count}${moved ? ` (${signed(moved.after - moved.before)})` : ""}`;
            })
            .join(", ");
        case "github":
          return `${result.section.title.toLowerCase()} ${result.items.length}`;
        case "checks":
          return `${result.section.title.toLowerCase()} ${result.checks.filter((c) => c.state === "active").length} active`;
        case "dependencies":
          return `ready now ${result.counts["ready"] ?? 0}`;
      }
    })
    .join("; ");

const depLabelMap = new Map<string, string>(Object.entries(depLabels));

const labelForKey = (result: SectionResult, key: string) => {
  if (result.type === "code") {
    return result.section.buckets.find((b) => b.id === key)?.label ?? key;
  }

  if (result.type === "dependencies") {
    return depLabelMap.get(key) ?? key;
  }

  return key;
};

/** Plain change facts fed to the summary prompt and Inbox markdown. */
export const changeFacts = (
  results: ReadonlyArray<SectionResult>,
  changes: RunChanges,
) =>
  results.flatMap((result) => {
    const change = changes?.[result.section.id];

    if (change === undefined) return [];

    const countParts = Object.entries(change.counts).map(([key, c]) => {
      const label = labelForKey(result, key);

      return `${label}: ${c.before} -> ${c.after} (${signed(c.after - c.before)})`;
    });

    if (
      countParts.length === 0 &&
      change.added.length === 0 &&
      change.removed.length === 0 &&
      change.moved.length === 0
    ) {
      return [];
    }

    return [
      {
        section: result.section.title,
        counts: countParts,
        added: change.added.length,
        removed: change.removed.length,
        moved: change.moved.length,
        sampleAdded: change.added.slice(0, 8),
        sampleMoved: change.moved.slice(0, 8),
      },
    ];
  });

/** Render concise Markdown for both the Inbox summary and `/reports/:id` fallback. */
export const renderStructuredMarkdown = (options: {
  readonly title: string;
  readonly results: ReadonlyArray<SectionResult>;
  readonly changes: RunChanges;
  readonly summary: string | null;
  readonly dashboardUrl: string | null;
}) => {
  const lead = options.summary ?? headline(options.results, options.changes);

  const missing = options.results.flatMap((r) =>
    r.type === "checks"
      ? r.checks
          .filter((c) => c.state === "missing")
          .map((c) => `${r.section.title}: \`${c.file}\``)
      : [],
  );

  const blocks: Array<string> = [lead];

  if (missing.length > 0) {
    blocks.push(
      `:::warning\n${plural(missing.length, "checked file is", "checked files are")} missing: ${missing.join(", ")}.\n:::`,
    );
  }

  for (const result of options.results) {
    const change = options.changes?.[result.section.id];
    const lines: Array<string> = [];

    if (result.type === "code") {
      const headers = result.section.buckets.map((b) => b.label);

      const values = result.section.buckets.map((b) =>
        String(result.counts[b.id] ?? 0),
      );

      lines.push(
        `| ${headers.join(" | ")} |`,
        `| ${headers.map(() => "---").join(" | ")} |`,
        `| ${values.join(" | ")} |`,
      );
    } else if (result.type === "dependencies") {
      const headers = Reports.dependencyCategories.map((c) => depLabels[c]);

      const values = Reports.dependencyCategories.map((c) =>
        String(result.counts[c] ?? 0),
      );

      lines.push(
        `| ${headers.join(" | ")} |`,
        `| ${headers.map(() => "---").join(" | ")} |`,
        `| ${values.join(" | ")} |`,
      );

      if (result.blockers.length > 0) {
        lines.push(
          "",
          "Biggest blockers:",
          ...result.blockers
            .slice(0, 5)
            .map(
              (b) =>
                `- \`${b.name}\` (${b.kind}): only blocker of ${plural(b.sole, "file")}, blocks ${b.files}`,
            ),
        );
      }
    } else if (result.type === "github") {
      if (result.items.length === 0) {
        lines.push("None.");
      } else {
        lines.push(
          ...result.items
            .slice(0, 12)
            .map(
              (item) =>
                `- [${item.repository}#${item.number} ${item.title}](${item.url}) by ${item.author}`,
            ),
        );

        if (result.items.length > 12) {
          lines.push(`- and ${result.items.length - 12} more`);
        }
      }
    } else {
      lines.push(
        ...result.checks.map(
          (check) => `- **${check.title}** (${check.state}): \`${check.file}\``,
        ),
      );
    }

    if (change !== undefined && Object.keys(change.counts).length > 0) {
      const moved = Object.entries(change.counts)
        .map(
          ([k, c]) =>
            `${k} ${c.before} -> ${c.after} (${signed(c.after - c.before)})`,
        )
        .join(", ");

      lines.push("", `Since last run: ${moved}`);
    }

    blocks.push(
      `<details>\n<summary>${result.section.title}</summary>\n\n${lines.join("\n")}\n\n</details>`,
    );
  }

  if (options.dashboardUrl !== null) {
    blocks.push(`[Open full report in Upkeep](${options.dashboardUrl})`);
  }

  return blocks.join("\n\n");
};
