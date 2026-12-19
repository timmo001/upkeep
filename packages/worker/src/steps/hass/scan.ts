/**
 * The `hass-scan` step's scanners, lifted from `pre-rebuild`'s report
 * scanner without its decision-model filter: static code, pattern, bucket and
 * metric scans, Lit dependency and blocker analysis, file checks, GitHub
 * search (every hit kept), snapshot diffing and Markdown output.
 */
import { Graphql } from "@timmo001/effect-gh";
import { Effect, FileSystem, Path, Schema } from "effect";
import * as Reports from "./sections.ts";

const OTHER_GROUP = "Other";
const KEYWORDS = new Set(["if", "for", "while", "switch", "return", "super"]);
const PAGE_SIZE = 50;
const DEFAULT_LIMIT = 100;

/** One checked-out repository scanned at a ref. */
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
}

export interface GithubResult {
  readonly type: "github";
  readonly section: Reports.GithubSection;
  readonly items: ReadonlyArray<GithubItem>;
}

export type CheckState = "active" | "resolved" | "missing";

const checkStates: ReadonlyArray<CheckState> = [
  "active",
  "resolved",
  "missing",
];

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

/** Search GitHub for issues and pull requests; every hit is kept. */
export const runGithubSection = Effect.fn("reports.github")(function* (
  section: Reports.GithubSection,
  options: { readonly since: string },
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
          },
        ]
      : [],
  );

  return {
    type: "github",
    section,
    items: found,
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
          checkStates.map((state) => [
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

export const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

/**
 * How many files still hold what the scan is moving away from: the files in
 * every code bucket not toned `good` in a code section, and none in any
 * other section.
 */
export const holdingOf = (result: SectionResult) =>
  result.type === "code"
    ? result.section.buckets
        .filter((bucket) => bucket.tone !== "good")
        .reduce((sum, bucket) => sum + (result.counts[bucket.id] ?? 0), 0)
    : 0;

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

/** A section's headline: its counts on one line. */
export const headlineOf = (result: SectionResult) => {
  switch (result.type) {
    case "code":
      return result.section.buckets
        .map(
          (bucket) =>
            `${bucket.label.toLowerCase()} ${result.counts[bucket.id] ?? 0}`,
        )
        .join(", ");
    case "github":
      return `${result.section.title.toLowerCase()} ${result.items.length}`;
    case "checks":
      return `${result.section.title.toLowerCase()} ${result.checks.filter((c) => c.state === "active").length} active`;
    case "dependencies":
      return `ready now ${result.counts["ready"] ?? 0}`;
  }
};

/** What a section writes into the report: its checked files that are missing, and its body in Markdown. */
export const describeSection = (result: SectionResult) => {
  const missing =
    result.type === "checks"
      ? result.checks
          .filter((c) => c.state === "missing")
          .map((c) => `${result.section.title}: \`${c.file}\``)
      : [];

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

  return { missing, body: lines.join("\n") };
};

const pullRequestsByPath = (
  github: ReadonlyArray<GithubResult>,
  codeId: string,
) => {
  const byPath = new Map<string, Array<number>>();

  for (const result of github) {
    if (result.section.filesFor !== codeId) continue;

    for (const item of result.items) {
      for (const file of item.files) {
        const list = byPath.get(file) ?? [];

        list.push(item.number);
        byPath.set(file, list);
      }
    }
  }

  return byPath;
};

/**
 * Every section scanned over one checkout, in the order they're declared:
 * GitHub searches first (a code section reads the open pull requests whose
 * files they list), then code and checks sections, then dependency analyses
 * over the code results. A dependency section whose code section isn't among
 * those scanned is left out.
 */
export const scanSections = Effect.fn("hass.scan")(function* (
  sections: ReadonlyArray<Reports.Section>,
  checkout: ReportCheckout,
  options: { readonly since: string },
) {
  const github: Array<GithubResult> = [];

  for (const section of sections)
    if (section.type === "github")
      github.push(yield* runGithubSection(section, options));

  const codes = new Map<string, CodeResult>();

  const byId = new Map<string, SectionResult>(
    github.map((result) => [result.section.id, result]),
  );

  for (const section of sections) {
    if (section.type === "code") {
      const result = yield* runCodeSection(
        section,
        checkout,
        pullRequestsByPath(github, section.id),
      );

      codes.set(section.id, result);
      byId.set(section.id, result);
    } else if (section.type === "checks") {
      byId.set(section.id, yield* runChecksSection(section, checkout));
    }
  }

  const ordered: Array<SectionResult> = [];

  for (const section of sections) {
    if (section.type === "dependencies") {
      const source = codes.get(section.of);

      if (source !== undefined)
        ordered.push(
          yield* runDependenciesSection(section, source, checkout.path),
        );
    } else {
      const found = byId.get(section.id);

      if (found !== undefined) ordered.push(found);
    }
  }

  return ordered;
});
