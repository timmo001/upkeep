/**
 * Renders a saved report entry as one self-contained Groundwork page: a
 * structured report's scanner results as stat tiles, progress meters and
 * tables, or an agent report's Markdown as prose. The server renders it on
 * demand for exports and the worker attaches it to the Inbox message, from
 * the same entry, so both show the same page.
 */
import * as report from "@timmo001/groundwork-pages";
import { plural, signed } from "@timmo001/groundwork-pages";
import { reportAssets } from "@timmo001/groundwork-pages/assets" with { type: "macro" };
import { Reports } from "@upkeep/api";
import { Option, Schema } from "effect";
import { Marked } from "marked";
import { filterXSS } from "xss";

/** What a report page is made from: the saved entry and its report's title. */
export interface ReportPageInput {
  readonly title: string;
  readonly description: string | null;
  /** The run's date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly summary: string | null;
  readonly summaryModel: string | null;
  readonly markdown: string;
  /** The entry's JSON-encoded structured data, null for an agent report. */
  readonly data: string | null;
}

// Bundled when Upkeep is built, so the compiled binary carries the page's CSS and script
const assets = await reportAssets();

const decodeData = Schema.decodeUnknownOption(
  Schema.fromJsonString(Reports.StructuredReportData),
);

type Result = Reports.StructuredReportData["results"][number];

type Of<Type extends Result["type"]> = Extract<Result, { type: Type }>;

type Changes = Reports.StructuredReportData["changes"];

type SectionChange = Reports.StructuredSectionChanges;

type Tone = Reports.ReportTone;

const reportTones: Readonly<Record<Tone, report.Tone>> = {
  good: "success",
  warn: "warning",
  bad: "danger",
  neutral: "neutral",
};

const toneOf = (tone: Tone | undefined) => reportTones[tone ?? "neutral"];

const fileUrl = (
  result: Of<"code"> | Of<"checks"> | Of<"dependencies">,
  path: string,
) =>
  `https://github.com/${result.checkout.repository}/blob/${result.checkout.branch}/${path}`;

const categoryInfo = (
  section: Reports.DependenciesSection,
): Record<
  Reports.DependencyCategory,
  { label: string; detail: string; tone: Tone }
> => {
  const property = `\`${section.property}\``;

  return {
    ready: {
      label: "Ready now",
      detail: "Only reads members that existing contexts cover.",
      tone: "good",
    },
    unused: {
      label: "Never read",
      detail: `Declares ${property} but never reads it, so the field and its bindings can go.`,
      tone: "good",
    },
    helper: {
      label: "Narrow helpers first",
      detail: `Blocked only by helpers typed \`${section.broadType}\` that just need a narrower type.`,
      tone: "warn",
    },
    child: {
      label: "Blocked by a child",
      detail: `Binds \`.${section.property}\` on a child element that still needs it.`,
      tone: "bad",
    },
    other: {
      label: "Broader work",
      detail:
        "Calls helpers that need more than a narrower type, or reads members no context covers.",
      tone: "bad",
    },
    pr: {
      label: "In an open PR",
      detail: "Already changed by an open pull request.",
      tone: "neutral",
    },
    container: {
      label: `Keeps ${section.property}`,
      detail: `Containers, routers and providers expected to keep ${property}.`,
      tone: "neutral",
    },
  };
};

type DependencyFile = Of<"dependencies">["files"][number];

const isRemaining = (file: DependencyFile) =>
  file.category !== "container" && file.category !== "pr";

const blockersOf = (file: DependencyFile) => [
  ...file.children,
  ...file.narrowable,
  ...file.broad,
];

/** "16 of 22 state summary rows" for the groups with most of `files`. */
const groupShares = (
  files: ReadonlyArray<DependencyFile>,
  remaining: ReadonlyArray<DependencyFile>,
  limit: number,
) => {
  const counts = new Map<string, number>();

  for (const file of files)
    counts.set(file.group, (counts.get(file.group) ?? 0) + 1);

  return [...counts.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(
      ([group, count]) =>
        `${count} of ${remaining.filter((file) => file.group === group).length} ${group.toLowerCase()}`,
    );
};

interface Impact {
  readonly text: string;
  readonly tone: Tone;
}

const prerequisiteImpact = (
  result: Of<"dependencies">,
  step: NonNullable<Reports.DependenciesSection["prerequisites"]>[number],
): Array<Impact> => {
  const remaining = result.files.filter(isRemaining);
  const impacts: Array<Impact> = [];

  if (step.blockers !== undefined && step.blockers.length > 0) {
    const names = new Set(step.blockers);

    const blocked = remaining.filter((file) =>
      blockersOf(file).some((name) => names.has(name)),
    );

    const freed = blocked.filter(
      (file) =>
        file.uncovered.length === 0 &&
        blockersOf(file).every((name) => names.has(name)),
    );

    impacts.push(
      { text: `${plural(freed.length, "file")} unblocked`, tone: "good" },
      ...groupShares(freed, remaining, 2).map((text) => ({
        text,
        tone: "good" as const,
      })),
      { text: `${blocked.length} blocked in all`, tone: "neutral" },
    );
  }

  if (step.bindings !== undefined && step.bindings.length > 0) {
    const counts = step.bindings.map(
      (tag) => [tag, result.bindings[tag] ?? 0] as const,
    );

    const total = counts.reduce((sum, [, count]) => sum + count, 0);

    impacts.push(
      { text: `${plural(total, "binding")} to remove`, tone: "good" },
      {
        text: counts.map(([tag, count]) => `${count} ${tag}`).join(", "),
        tone: "neutral",
      },
    );
  }

  if (step.category !== undefined) {
    const info = categoryInfo(result.section)[step.category];

    impacts.push({
      text: `${plural(result.counts[step.category] ?? 0, "file")}: ${info.label.toLowerCase()}`,
      tone: info.tone,
    });
  }

  if (step.note !== undefined) {
    const note = result.section.notes?.find((entry) => entry.id === step.note);

    const count = remaining.filter((file) =>
      file.notes.includes(step.note ?? ""),
    ).length;

    impacts.push({
      text: `${plural(count, "file")}: ${note?.label ?? step.note}`,
      tone: note?.tone ?? "warn",
    });
  }

  return impacts;
};

const topHelpers = (result: Of<"dependencies">, limit: number) =>
  result.blockers
    .filter(
      (blocker) =>
        blocker.kind === "helper" &&
        result.files.some((file) => file.narrowable.includes(blocker.name)),
    )
    .toSorted((a, b) => b.files - a.files || a.name.localeCompare(b.name))
    .slice(0, limit);

/** Files of a code section's list, ordered by its first metric, then path. */
const codeListFiles = (
  result: Of<"code">,
  list: NonNullable<Reports.CodeSection["lists"]>[number],
) =>
  result.files
    .filter(
      (file) =>
        file.bucket === list.bucket &&
        file.path.startsWith(list.prefix ?? "") &&
        Object.entries(list.max ?? {}).every(
          ([name, max]) => (file.metrics[name] ?? 0) <= max,
        ) &&
        Object.entries(list.min ?? {}).every(
          ([name, min]) => (file.metrics[name] ?? 0) >= min,
        ),
    )
    .toSorted((a, b) => {
      const [metric] = Object.keys(list.max ?? list.min ?? {});

      return metric === undefined
        ? a.path.localeCompare(b.path)
        : (a.metrics[metric] ?? 0) - (b.metrics[metric] ?? 0) ||
            a.path.localeCompare(b.path);
    });

/** Files of a dependencies list, fewest reads first. */
const dependencyListFiles = (
  result: Of<"dependencies">,
  list: NonNullable<Reports.DependenciesSection["lists"]>[number],
) =>
  result.files
    .filter(
      (file) =>
        list.categories.includes(file.category) &&
        (list.prefixes === undefined ||
          list.prefixes.some((prefix) => file.path.startsWith(prefix))) &&
        !(list.excludePrefixes ?? []).some((prefix) =>
          file.path.startsWith(prefix),
        ) &&
        (list.maxReads === undefined || file.reads <= list.maxReads) &&
        !(list.excludeNotes ?? []).some((note) => file.notes.includes(note)),
    )
    .toSorted((a, b) => a.reads - b.reads || a.path.localeCompare(b.path));

interface ChangeLine {
  readonly text: string;
  readonly items: ReadonlyArray<{
    readonly text: string;
    readonly url?: string;
  }>;
}

const SHOWN = 10;

const movesOf = (change: SectionChange, label: (id: string) => string) => {
  const byMove = new Map<string, Array<string>>();

  for (const { key, from, to } of change.moved) {
    const name = `${label(from)} → ${label(to)}`;

    byMove.set(name, [...(byMove.get(name) ?? []), key]);
  }

  return byMove;
};

const codeChanges = (
  result: Of<"code">,
  change: SectionChange,
): Array<ChangeLine> => {
  const labels = new Map(
    result.section.buckets.map((bucket) => [bucket.id, bucket.label]),
  );

  const counts = result.section.buckets.flatMap((bucket) => {
    const moved = change.counts[bucket.id];

    return moved === undefined
      ? []
      : [
          `${bucket.label} ${moved.before} → ${moved.after} (${signed(moved.after - moved.before)})`,
        ];
  });

  return [
    ...(counts.length > 0 ? [{ text: counts.join(", "), items: [] }] : []),
    ...[...movesOf(change, (id) => labels.get(id) ?? id).entries()].map(
      ([name, paths]) => ({
        text: `${plural(paths.length, "file")} moved ${name}`,
        items: paths
          .slice(0, SHOWN)
          .map((path) => ({ text: path, url: fileUrl(result, path) })),
      }),
    ),
    ...(change.added.length > 0
      ? [
          {
            text: `${plural(change.added.length, "file")} newly counted`,
            items: [],
          },
        ]
      : []),
    ...(change.removed.length > 0
      ? [
          {
            text: `${plural(change.removed.length, "file")} no longer counted (removed or no longer matching)`,
            items: [],
          },
        ]
      : []),
  ];
};

const githubChanges = (
  result: Of<"github">,
  change: SectionChange,
): Array<ChangeLine> => {
  const byKey = new Map(result.items.map((item) => [`#${item.number}`, item]));

  return [
    ...(change.added.length > 0
      ? [
          {
            text: `New: ${change.added.length}`,
            items: change.added.map(({ key, to }) => {
              const url = byKey.get(key)?.url;

              return url === undefined
                ? { text: `${key} ${to}` }
                : { text: `${key} ${to}`, url };
            }),
          },
        ]
      : []),
    ...(change.removed.length > 0
      ? [
          {
            text: `No longer matched by the search: ${change.removed.length}`,
            items: change.removed.map(({ key, from }) => ({
              text: `${key} ${from}`,
            })),
          },
        ]
      : []),
  ];
};

const checksChanges = (change: SectionChange): Array<ChangeLine> =>
  change.moved.length > 0 || change.added.length > 0
    ? [
        {
          text: `${plural(change.moved.length + change.added.length, "check")} changed`,
          items: [
            ...change.moved.map(({ key, from, to }) => ({
              text: `${key}: ${from} → ${to}`,
            })),
            ...change.added.map(({ key, to }) => ({
              text: `${key}: new, ${to}`,
            })),
          ],
        },
      ]
    : [];

const dependencyChanges = (
  result: Of<"dependencies">,
  change: SectionChange,
): Array<ChangeLine> => {
  const info = categoryInfo(result.section);

  const label = (id: string) => {
    const category = Reports.dependencyCategories.find((entry) => entry === id);

    return category === undefined ? id : info[category].label;
  };

  const counts = Reports.dependencyCategories.flatMap((category) => {
    const moved = change.counts[category];

    return moved === undefined
      ? []
      : [
          `${info[category].label} ${moved.before} → ${moved.after} (${signed(moved.after - moved.before)})`,
        ];
  });

  return [
    ...(counts.length > 0 ? [{ text: counts.join(", "), items: [] }] : []),
    ...[...movesOf(change, label).entries()].map(([name, paths]) => ({
      text: `${plural(paths.length, "file")} moved ${name}`,
      items: paths
        .slice(0, SHOWN)
        .map((path) => ({ text: path, url: fileUrl(result, path) })),
    })),
    ...(change.removed.length > 0
      ? [
          {
            text: `${plural(change.removed.length, "file")} no longer hold it`,
            items: change.removed
              .slice(0, SHOWN)
              .map(({ key }) => ({ text: key, url: fileUrl(result, key) })),
          },
        ]
      : []),
  ];
};

const changeLines = (result: Result, changes: Changes): Array<ChangeLine> => {
  const change = changes?.[result.section.id];

  if (change === undefined) return [];

  switch (result.type) {
    case "code":
      return codeChanges(result, change);
    case "github":
      return githubChanges(result, change);
    case "checks":
      return checksChanges(change);
    case "dependencies":
      return dependencyChanges(result, change);
  }
};

const changesBlock = (result: Result, changes: Changes): report.Content => {
  const lines = changeLines(result, changes);

  if (lines.length === 0) return null;

  return [
    report.heading("Since last run"),
    report.list(
      lines.map((line) => ({
        content: line.text,
        items: line.items.map((item) =>
          item.url === undefined ? item.text : report.link(item.text, item.url),
        ),
      })),
    ),
  ];
};

const sectionOptions = (section: {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
}) => ({
  id: section.id,
  title: section.title,
  description:
    section.description === undefined
      ? undefined
      : report.prose(section.description),
});

const yesNo = (value: boolean) => [value ? "yes" : "no"];

const codeBlock = (result: Of<"code">, changes: Changes): report.Content => {
  const { section } = result;
  const change = changes?.[section.id];

  const segments = (
    counts: Readonly<Record<string, number>>,
  ): Array<report.Segment> =>
    section.buckets.map((bucket) => ({
      label: bucket.label,
      value: counts[bucket.id] ?? 0,
      tone: toneOf(bucket.tone),
    }));

  const groups = new Map<string, Record<string, number>>();

  for (const file of result.files) {
    const counts = groups.get(file.group) ?? {};

    counts[file.bucket] = (counts[file.bucket] ?? 0) + 1;
    groups.set(file.group, counts);
  }

  const pending = (counts: Record<string, number>) =>
    section.buckets
      .filter((bucket) => bucket.tone !== "good")
      .reduce((sum, bucket) => sum + (counts[bucket.id] ?? 0), 0);

  const byGroup = [...groups.entries()].toSorted(
    (a, b) => pending(b[1]) - pending(a[1]),
  );

  const total = result.files.length;

  const done = section.buckets
    .filter((bucket) => bucket.tone === "good")
    .reduce((sum, bucket) => sum + (result.counts[bucket.id] ?? 0), 0);

  const buckets = new Map(section.buckets.map((bucket) => [bucket.id, bucket]));
  const hasPrs = result.files.some((file) => file.pullRequests.length > 0);
  const hasAllowed = result.files.some((file) => file.allowed);

  return report.section(
    sectionOptions(section),
    report.breakdown(segments(result.counts)),
    report.stats(
      section.buckets.map((bucket) => {
        const moved = change?.counts[bucket.id];

        return {
          label: bucket.label,
          value: result.counts[bucket.id] ?? 0,
          tone: toneOf(bucket.tone),
          delta: moved ? signed(moved.after - moved.before) : undefined,
        };
      }),
    ),
    changesBlock(result, changes),
    report.heading(
      "By group",
      total > 0 ? `${Math.round((done / total) * 100)}% done` : undefined,
    ),
    report.table({
      label: `${section.title} by group`,
      columns: [
        { id: "group", header: "Group", wide: true },
        ...section.buckets.map((bucket) => ({
          id: bucket.id,
          header: bucket.label,
          numeric: true,
        })),
        { id: "progress", header: "Progress", sortable: false },
      ],
      rows: byGroup.map(([name, counts]) => ({
        group: name,
        ...Object.fromEntries(
          section.buckets.map((bucket) => [bucket.id, counts[bucket.id] ?? 0]),
        ),
        progress: { segments: segments(counts) },
      })),
    }),
    (section.lists ?? []).map((entry) => {
      const files = codeListFiles(result, entry);

      return report.expansion(
        {
          heading: entry.title,
          aside: report.chip(plural(files.length, "file")),
        },
        report.list(
          files.map((file) =>
            report.chips(
              report.link(file.path, fileUrl(result, file.path), {
                mono: true,
              }),
              Object.entries(file.metrics).map(([name, value]) =>
                report.delta(`${name} ${value}`),
              ),
              file.pullRequests.map((number) =>
                report.chip(`#${number}`, { tone: "accent" }),
              ),
            ),
          ),
        ),
      );
    }),
    report.heading("All files"),
    report.table({
      label: `${section.title}: all files`,
      group: "group",
      groupsCollapsed: true,
      contained: true,
      sort: "path",
      search: "always",
      searchLabel: "Filter by path",
      columns: [
        { id: "path", header: "File", wide: true },
        { id: "group", header: "Group" },
        { id: "state", header: "State" },
        { id: "notes", header: "", sortable: false, searchable: false },
      ],
      filters: [
        {
          id: "bucket",
          label: "State",
          options: section.buckets.map((bucket) => ({
            value: bucket.id,
            label: bucket.label,
          })),
        },
        ...(hasPrs
          ? [
              {
                id: "pr",
                label: "Pull request",
                options: [
                  { value: "yes", label: "In a PR" },
                  { value: "no", label: "Not in a PR" },
                ],
              },
            ]
          : []),
        ...(hasAllowed
          ? [
              {
                id: "allowed",
                label: "Allowed",
                options: [
                  { value: "yes", label: "Allowed" },
                  { value: "no", label: "Not allowed" },
                ],
              },
            ]
          : []),
      ],
      rows: result.files.map((file) => {
        const bucket = buckets.get(file.bucket);
        const label = bucket?.label ?? file.bucket;

        return {
          path: {
            text: file.path,
            href: fileUrl(result, file.path),
            mono: true,
          },
          group: file.group,
          state: {
            value: label,
            badges: [{ text: label, tone: toneOf(bucket?.tone) }],
          },
          notes: {
            value: "",
            chips: [
              ...Object.entries(file.metrics)
                .filter(([, value]) => value > 0)
                .map(([name, value]) => ({ text: `${name} ${value}` })),
              ...file.pullRequests.map((number) => ({
                text: `#${number}`,
                tone: "accent" as const,
              })),
              ...(file.allowed ? [{ text: "Allowed" }] : []),
            ],
          },
          bucket: [file.bucket],
          pr: yesNo(file.pullRequests.length > 0),
          allowed: yesNo(file.allowed),
        };
      }),
    }),
  );
};

const githubBlock = (
  result: Of<"github">,
  changes: Changes,
): report.Content => {
  const added = new Set(
    changes?.[result.section.id]?.added.map(({ key }) => key) ?? [],
  );

  return report.section(
    {
      ...sectionOptions(result.section),
      actions: report.chip(plural(result.items.length, "result")),
    },
    report.cards(
      result.items.map((item) => ({
        heading: `#${item.number} ${item.title}`,
        href: item.url,
        content: report.chips(
          added.has(`#${item.number}`)
            ? report.chip("New", { tone: "accent" })
            : null,
          item.draft ? report.badge("Draft", { tone: "warning" }) : null,
          item.state === "MERGED"
            ? report.badge("Merged", { tone: "success" })
            : null,
          report.chip(item.author),
          item.additions === undefined
            ? null
            : report.chip(`+${item.additions} / −${item.deletions ?? 0}`),
          report.chip((item.mergedAt ?? item.updatedAt).slice(0, 10)),
          item.files.length > 0
            ? report.chip(plural(item.files.length, "file"))
            : null,
        ),
      })),
    ),
    result.dropped > 0
      ? report.note(
          `${plural(result.dropped, "result")} left out as not relevant by the decision model.`,
        )
      : null,
    changesBlock(result, changes),
  );
};

const checkStates = {
  active: { label: "Active", tone: "danger" },
  resolved: { label: "Resolved", tone: "success" },
  missing: { label: "File missing", tone: "warning" },
} as const satisfies Record<string, { label: string; tone: report.Tone }>;

const checksBlock = (
  result: Of<"checks">,
  changes: Changes,
): report.Content => {
  const verdicts = result.checks.some((check) => check.verdict !== undefined);

  return report.section(
    sectionOptions(result.section),
    report.table({
      label: result.section.title,
      columns: [
        { id: "check", header: "Check" },
        { id: "state", header: "State" },
        { id: "finding", header: "Finding", wide: true },
        ...(verdicts ? [{ id: "verdict", header: "Verdict" }] : []),
      ],
      rows: result.checks.map((check) => {
        const state = checkStates[check.state];

        return {
          check: {
            text: check.title,
            detail: {
              text: check.file,
              href: fileUrl(result, check.file),
              mono: true,
            },
          },
          state: {
            value: state.label,
            badges: [{ text: state.label, tone: state.tone }],
          },
          finding: { text: check.finding, muted: true },
          verdict:
            check.verdict !== undefined && check.state === "active"
              ? {
                  value: check.verdict,
                  badges: [{ text: check.verdict, tone: toneOf(check.tone) }],
                }
              : null,
        };
      }),
    }),
    changesBlock(result, changes),
  );
};

const dependencyTable = (
  result: Of<"dependencies">,
  label: string,
  files: ReadonlyArray<DependencyFile>,
  grouped: boolean,
) =>
  report.table({
    label,
    group: grouped ? "group" : undefined,
    groupsCollapsed: grouped,
    contained: grouped,
    columns: [
      { id: "path", header: "File", wide: true },
      ...(grouped ? [{ id: "group", header: "Group" }] : []),
      { id: "reads", header: "Reads", numeric: true },
      {
        id: "uses",
        header: "Uses and blockers",
        sortable: false,
        searchable: false,
      },
    ],
    rows: files.map((file) => ({
      path: { text: file.path, href: fileUrl(result, file.path), mono: true },
      group: file.group,
      reads: file.reads,
      uses: {
        value: "",
        chips: [
          ...file.contexts.map((context) => ({ text: context })),
          ...file.uncovered.map((member) => ({
            text: `.${member}`,
            tone: "danger" as const,
          })),
          ...blockersOf(file).map((name) => ({
            text: name,
            tone: "warning" as const,
          })),
          ...file.notes.map((id) => {
            const note = result.section.notes?.find((entry) => entry.id === id);

            return {
              text: note?.label ?? id,
              tone: toneOf(note?.tone ?? "warn"),
            };
          }),
          ...file.pullRequests.map((number) => ({
            text: `#${number}`,
            tone: "accent" as const,
          })),
        ],
      },
    })),
  });

const dependenciesBlock = (
  result: Of<"dependencies">,
  changes: Changes,
): report.Content => {
  const { section } = result;
  const info = categoryInfo(section);
  const change = changes?.[section.id];
  const steps = section.prerequisites ?? [];
  const blockers = result.blockers.slice(0, 15);

  return report.section(
    sectionOptions(section),
    report.stats(
      Reports.dependencyCategories.map((category) => {
        const moved = change?.counts[category];

        return {
          label: info[category].label,
          value: result.counts[category] ?? 0,
          tone: toneOf(info[category].tone),
          delta: moved ? signed(moved.after - moved.before) : undefined,
          hint: info[category].detail.replaceAll("`", ""),
        };
      }),
    ),
    report.expansion(
      { heading: "What the categories mean" },
      report.list(
        Reports.dependencyCategories.map((category) => [
          report.html`<strong>${info[category].label}</strong>: `,
          report.prose(info[category].detail),
        ]),
      ),
    ),
    changesBlock(result, changes),
    steps.length > 0
      ? [
          report.heading("Next steps"),
          report.list(
            steps.map((step) => ({
              content: [
                report.html`<strong>${step.title}</strong>`,
                report.paragraph(report.prose(step.text)),
                report.chips(
                  prerequisiteImpact(result, step).map((impact) =>
                    report.chip(impact.text, { tone: toneOf(impact.tone) }),
                  ),
                  step.category === "helper"
                    ? topHelpers(result, 8).map((blocker) =>
                        report.chip(`${blocker.name} ${blocker.files}`),
                      )
                    : null,
                ),
              ],
            })),
            { ordered: true },
          ),
        ]
      : null,
    blockers.length > 0
      ? [
          report.heading("Biggest blockers"),
          report.table({
            label: `${section.title}: biggest blockers`,
            columns: [
              { id: "blocker", header: "Blocker" },
              { id: "kind", header: "Kind" },
              { id: "sole", header: "Only blocker of", numeric: true },
              { id: "files", header: "Blocks", numeric: true },
              { id: "where", header: "Where it's the only one", wide: true },
            ],
            rows: blockers.map((blocker) => ({
              blocker: {
                text: blocker.name,
                href:
                  blocker.path === undefined
                    ? undefined
                    : fileUrl(result, blocker.path),
                mono: true,
              },
              kind: blocker.kind,
              sole: blocker.sole,
              files: blocker.files,
              where: {
                text: blocker.soleGroups
                  .slice(0, 3)
                  .map(
                    (group) =>
                      `${group.count} of ${group.of} ${group.group.toLowerCase()}`,
                  )
                  .join(", "),
                muted: true,
              },
            })),
          }),
        ]
      : null,
    (section.lists ?? []).map((entry) => {
      const files = dependencyListFiles(result, entry);

      return [
        report.heading(entry.title, plural(files.length, "file")),
        entry.description === undefined || entry.description === ""
          ? null
          : report.paragraph(report.prose(entry.description)),
        dependencyTable(
          result,
          `${section.title}: ${entry.title}`,
          files,
          entry.grouped === true,
        ),
      ];
    }),
  );
};

const sectionBlock = (result: Result, changes: Changes): report.Content => {
  switch (result.type) {
    case "code":
      return codeBlock(result, changes);
    case "github":
      return githubBlock(result, changes);
    case "checks":
      return checksBlock(result, changes);
    case "dependencies":
      return dependenciesBlock(result, changes);
  }
};

/** Markdown from an agent as filtered HTML, with GitHub's tags and no scripts. */
const markdownHtml = (markdown: string) =>
  report.raw(
    filterXSS(new Marked({ gfm: true }).parse(markdown, { async: false }), {
      stripIgnoreTag: true,
      stripIgnoreTagBody: ["script", "style"],
    }),
  );

const summaryAlert = (input: ReportPageInput): report.Content =>
  input.summary === null
    ? null
    : report.alert({ tone: "info", heading: "What changed" }, [
        input.summary,
        ...(input.summaryModel === null
          ? []
          : [" ", report.delta(input.summaryModel)]),
      ]);

/** The saved entry as one self-contained Groundwork page. */
export const renderReportHtml = (input: ReportPageInput) => {
  const structured =
    input.data === null
      ? undefined
      : Option.getOrUndefined(decodeData(input.data));

  const checkouts =
    structured === undefined
      ? []
      : [
          ...new Map(
            structured.checkouts.map(
              (checkout) =>
                [
                  `${checkout.repository}@${checkout.branch}`,
                  checkout,
                ] as const,
            ),
          ).values(),
        ];

  const body =
    structured === undefined
      ? [
          // The summary of an agent report is its headline, already in its text
          report.section(
            { id: "report", title: "Report" },
            report.paragraph(markdownHtml(input.markdown)),
          ),
        ]
      : [
          summaryAlert(input),
          structured.changes === undefined
            ? report.note("First run, so changes show from the next one.")
            : null,
          structured.results.map((result) =>
            sectionBlock(result, structured.changes),
          ),
        ];

  return report.reportPage({
    title: input.title,
    description: input.description ?? undefined,
    lang: "en-GB",
    brand: "Upkeep",
    storageKey: "upkeep-report:theme",
    meta: [
      report.chip(input.date),
      ...checkouts.map((checkout) =>
        report.chip(
          `${checkout.repository}@${checkout.branch} ${checkout.commit}`,
          {
            href: `https://github.com/${checkout.repository}/commit/${checkout.commit}`,
          },
        ),
      ),
    ],
    assets,
    body,
  });
};

/** The download name of an entry's export, such as `hass-removal-2026-12-16.html`. */
export const reportFileName = (
  id: string,
  at: number,
  extension: "html" | "md",
) => `${id}-${new Date(at).toISOString().slice(0, 10)}.${extension}`;

/** What the Inbox's attachment rules would stop in a page, for tests of the exports. */
export { checkPage } from "@timmo001/groundwork-pages";
