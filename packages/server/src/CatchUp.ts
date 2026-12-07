/**
 * How the Catch up page is put together, kept apart from the store so the
 * rules read in one place: which areas there are, from the worker's settings
 * and from what uses what, where each group of changes goes, what needs
 * doing now, and the order the sections are read in. Plain data in, plain
 * data out, with no model.
 */
import { Domain } from "@upkeep/api";

/** A failed run since the earlier mark, with what it was working on. */
export interface FailedRun {
  readonly id: string;
  readonly job: string;
  /** The repositories it worked on or heals. */
  readonly repos: ReadonlyArray<string>;
  /** The release it was for, as `owner/name@tag`, or null. */
  readonly release: string | null;
  readonly error: string | null;
  readonly at: number;
}

/** A commit Upkeep itself pushed, by its run. */
export interface UpkeepChange {
  readonly repo: string;
  readonly run: string;
  readonly at: number;
}

/** Everything the page is built from, read in one go. */
export interface CatchUpInput {
  readonly now: number;
  readonly marks: Domain.CatchUp["marks"];
  readonly from: Domain.CatchUp["from"];
  /** The rules the catch-up job last sent, or null before its first run. */
  readonly rules: Domain.CatchUpRules | null;
  /** Timeline groups since the earlier `from`, with only others' items. */
  readonly groups: ReadonlyArray<Domain.TimelineGroup>;
  /** The login the timeline job reads as, which tells yours apart. */
  readonly login: string;
  readonly placements: ReadonlyArray<Domain.CatchUpPlacement>;
  readonly consumers: ReadonlyArray<{
    readonly repo: string;
    readonly consumer: string;
  }>;
  readonly tracked: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<FailedRun>;
  readonly changes: ReadonlyArray<UpkeepChange>;
  readonly attention: Domain.Attention;
  readonly ciJob: string;
  /** A catch-up run is waiting or running. */
  readonly sorting: boolean;
}

/** How many repositories use one before it's an area of its own. */
export const defaultHubAt = 8;

const lower = (repo: string) => repo.toLowerCase();

/** Whether a repository is work, from the worker's site patterns. */
export const contextOf = (
  repo: string,
  workSites: ReadonlyArray<string>,
): Domain.CatchUpContext =>
  Domain.onSite(`https://github.com/${repo}`, workSites) ? "work" : "personal";

/** A group's repository: its first item's, or its subject's. */
export const repoOf = (group: Domain.TimelineGroup) =>
  group.items[0]?.repo ?? group.subject?.key.split("#")[0] ?? "";

/**
 * Personal areas from what uses what. A repository that many others use is
 * a hub, such as a dotfiles or tooling repository, and stays an area of its
 * own rather than joining everything together. The rest join the
 * repositories they're linked to, and each piece is named after the
 * repository most of it uses.
 */
export const personalAreas = (
  repos: ReadonlyArray<string>,
  edges: CatchUpInput["consumers"],
  hubAt: number,
): Array<Domain.CatchUpArea> => {
  const wanted = new Map(repos.map((repo) => [lower(repo), repo]));
  const used = new Map<string, number>();
  const degree = new Map<string, number>();

  const inside = edges.filter(
    (edge) =>
      wanted.has(lower(edge.repo)) &&
      wanted.has(lower(edge.consumer)) &&
      lower(edge.repo) !== lower(edge.consumer),
  );

  for (const { repo, consumer } of inside) {
    used.set(lower(repo), (used.get(lower(repo)) ?? 0) + 1);

    for (const each of [repo, consumer])
      degree.set(lower(each), (degree.get(lower(each)) ?? 0) + 1);
  }

  const hub = (repo: string) => (degree.get(repo) ?? 0) >= hubAt;
  const leader = new Map<string, string>();

  const find = (repo: string): string => {
    const next = leader.get(repo);

    if (next === undefined || next === repo) return repo;

    const root = find(next);

    leader.set(repo, root);

    return root;
  };

  for (const { repo, consumer } of inside) {
    const [a, b] = [lower(repo), lower(consumer)];

    if (hub(a) || hub(b)) continue;

    leader.set(find(a), find(b));
  }

  const pieces = new Map<string, Array<string>>();

  for (const key of wanted.keys()) {
    const root = hub(key) ? key : find(key);

    pieces.set(root, [...(pieces.get(root) ?? []), key]);
  }

  return [...pieces.values()]
    .map((piece) => {
      const named =
        piece.toSorted(
          (a, b) =>
            (used.get(b) ?? 0) - (used.get(a) ?? 0) || a.localeCompare(b),
        )[0] ?? "";

      const shown = wanted.get(named) ?? named;

      return {
        id: `uses:${lower(shown)}`,
        name: shown.split("/").at(-1) ?? shown,
        context: "personal" as const,
        repos: piece.map((key) => wanted.get(key) ?? key).toSorted(),
        labels: [],
        checked: false,
      };
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));
};

/** Every area: the worker's settings first, then personal ones from what uses what. */
export const areasOf = (
  rules: Domain.CatchUpRules | null,
  tracked: ReadonlyArray<string>,
  edges: CatchUpInput["consumers"],
): Array<Domain.CatchUpArea> => {
  if (rules === null) return [];

  const set = rules.areas.map((area): Domain.CatchUpArea => ({
    id: Domain.catchUpAreaId(area.name),
    ...area,
  }));

  const covered = new Set(
    set
      .filter((area) => area.context === "personal")
      .flatMap((area) => area.repos.map(lower)),
  );

  const personal = tracked.filter(
    (repo) =>
      contextOf(repo, rules.workSites) === "personal" &&
      !covered.has(lower(repo)),
  );

  return [
    ...set,
    ...personalAreas(personal, edges, rules.hubAt || defaultHubAt),
  ];
};

const dependencyBots = /^(renovate|dependabot)\[bot\]$/i;

const dependencyTitle =
  /^(chore\(deps[^)]*\)|build\(deps[^)]*\)|fix\(deps[^)]*\)|update |bump |lock file maintenance)/i;

/** What a reviewer or commenter does, as the timeline names it. */
const talk: ReadonlySet<string> = new Set([
  "approved",
  "requested changes",
  "reviewed",
  "commented",
  "commented on the code",
]);

/**
 * A bot reviewing or commenting, such as Copilot after every push: it says
 * nothing a person did, and what it asks of your own pull requests Shepherd
 * or Attention picks up.
 */
export const isBotTalk = (item: Domain.TimelineItem) =>
  talk.has(item.action) &&
  /^copilot$|\[bot\]$/i.test(item.actor ?? "") &&
  !dependencyBots.test(item.actor ?? "");

/** A dependency update, whoever made it. */
export const isDependency = (group: Domain.TimelineGroup) =>
  dependencyTitle.test(group.subject?.title ?? "") ||
  (group.items.length > 0 &&
    group.items.every(
      (item) =>
        dependencyBots.test(item.actor ?? "") ||
        dependencyTitle.test(item.title),
    ));

/** The longest line of a run's error Needs doing now shows. */
const maxDetail = 160;

/**
 * A run's error as one short line: its first line with text, cut short, as
 * an error can carry pages of a tool's output that the run's page shows. A
 * lead-in ending in a colon, such as "Couldn't bump a, b:", gives way to
 * the line after it, which says what failed.
 */
export const headline = (error: string) => {
  const lines = error
    .split("\n")
    .map((each) => each.trim())
    .filter((each) => each !== "");

  const line = lines.find((each) => !each.endsWith(":")) ?? lines[0] ?? "";

  return line.length <= maxDetail ? line : `${line.slice(0, maxDetail - 1)}…`;
};

/** How many lines of an error an excerpt keeps, and how long each. */
const excerptLines = 8;

const excerptWidth = 300;

/**
 * The lines of a run's error that say what went wrong: its first line, then
 * those naming an error or failure, each once and cut short.
 */
export const excerptOf = (error: string) => {
  const lines = error
    .split("\n")
    .map((each) => each.trim())
    .filter((each) => each !== "");

  const telling = lines.filter((each) =>
    /error|fail|cannot|not assignable/i.test(each),
  );

  return [...new Set([lines[0] ?? "", ...telling])]
    .filter((each) => each !== "")
    .slice(0, excerptLines)
    .map((each) =>
      each.length <= excerptWidth
        ? each
        : `${each.slice(0, excerptWidth - 1)}…`,
    )
    .join("\n");
};

/** A repository's name without its owner. */
const shortName = (repo: string) => repo.split("/").at(-1) ?? repo;

/** A list in words: "a, b and c". */
const listed = (words: ReadonlyArray<string>) =>
  words.length <= 1
    ? (words[0] ?? "")
    : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** A revert of something that went in. */
export const isRevert = (title: string) => /^revert\b/i.test(title);

/** Where a group goes: an area, Everything else or Dependencies. */
export type Placed =
  | { readonly section: string; readonly unchecked: boolean }
  | { readonly section: "other" | "dependencies" };

/**
 * The first area a group is in. One of a checked area's labels puts a group
 * straight in, with no check; in an area that isn't checked, its labels
 * filter what's in. A group in a checked area with no placement yet still
 * shows there, marked as not checked, so nothing hides until the next run;
 * one the worker left out tries the next area, and counts as dropped from
 * the one it left.
 */
export const placeGroup = (
  group: Domain.TimelineGroup,
  areas: ReadonlyArray<Domain.CatchUpArea>,
  placements: ReadonlyMap<string, Domain.CatchUpPlacement>,
  dropped: Map<string, number>,
): Placed => {
  if (isDependency(group)) return { section: "dependencies" };

  const repo = lower(repoOf(group));
  const labels = new Set((group.subject?.labels ?? []).map(lower));

  for (const area of areas) {
    const placed = placements.get(`${group.key}\u0000${area.id}`);

    // A search hit belongs to its area whatever its repository
    if (placed !== undefined && placed.subject !== null && placed.keep)
      return { section: area.id, unchecked: false };

    if (!area.repos.some((each) => lower(each) === repo)) continue;

    const labelled = area.labels.some((label) => labels.has(lower(label)));

    if (labelled) return { section: area.id, unchecked: false };

    if (!area.checked) {
      if (area.labels.length > 0) continue;

      return { section: area.id, unchecked: false };
    }

    if (placed === undefined) return { section: area.id, unchecked: true };

    if (placed.keep) return { section: area.id, unchecked: false };

    dropped.set(area.id, (dropped.get(area.id) ?? 0) + 1);
  }

  return { section: "other" };
};

/**
 * Search hits the timeline doesn't have, as groups of their own. Your own
 * are left out: when someone else acted on one, the timeline has it already.
 */
export const hitsOf = (
  placements: ReadonlyArray<Domain.CatchUpPlacement>,
  known: ReadonlySet<string>,
  login: string,
) => [
  ...new Map(
    placements.flatMap((placement) =>
      placement.subject === null ||
      !placement.keep ||
      known.has(placement.key) ||
      lower(placement.subject.author ?? "") === lower(login)
        ? []
        : [
            [
              placement.key,
              {
                key: placement.key,
                subject: placement.subject,
                lastAt: placement.at,
                items: [],
                more: 0,
              } satisfies Domain.TimelineGroup,
            ] as const,
          ],
    ),
  ).values(),
];

const reviewed: ReadonlySet<Domain.SignalKind> = new Set([
  "changes-requested",
  "approved",
]);

/**
 * Needs doing now: main CI going red, other jobs failing, reverts, reviews
 * asked of you and reviews on your pull requests. What others in a stack
 * wait on comes first, then the priority repositories, then the newest.
 */
export const needsNow = (input: CatchUpInput): Array<Domain.CatchUpNow> => {
  const from = Math.min(input.from.work, input.from.personal);
  const priority = new Set((input.rules?.priorityRepos ?? []).map(lower));
  const { items } = input.attention;

  // One run once, however many repositories it failed for
  const failures = input.failed.flatMap((run): Array<Domain.CatchUpNow> => {
    const [first] = run.repos;

    if (first === undefined) return [];

    const names = listed(run.repos.map(shortName));

    return [
      {
        kind: run.job === input.ciJob ? "ci-red" : "job-failed",
        title:
          run.job === input.ciJob
            ? `${names} ${run.repos.length === 1 ? "is" : "are"} red on the default branch`
            : `${run.job}${run.release === null ? "" : ` of ${run.release}`} failed for ${names}`,
        repo: first,
        url: `https://github.com/${first}`,
        at: run.at,
        detail: run.error === null ? null : headline(run.error),
        excerpt: run.error === null ? null : excerptOf(run.error),
        run: run.id,
        stack: false,
        priority: run.repos.some((repo) => priority.has(lower(repo))),
      },
    ];
  });

  const reverts = input.groups.flatMap((group): Array<Domain.CatchUpNow> => {
    const item = group.items.find(
      (each) => each.at >= from && isRevert(each.title),
    );

    if (item === undefined && !isRevert(group.subject?.title ?? "")) return [];

    const repo = repoOf(group);

    return [
      {
        kind: "revert",
        title: group.subject?.title ?? item?.title ?? "",
        repo,
        url: group.subject?.url ?? item?.url ?? "",
        at: group.lastAt,
        detail:
          item === undefined || item.actor === null ? null : `by ${item.actor}`,
        excerpt: null,
        run: null,
        stack: false,
        priority: priority.has(lower(repo)),
      },
    ];
  });

  const reviews = items.flatMap((item): Array<Domain.CatchUpNow> => {
    if (item.changedAt < from || item.hidden) return [];

    const kinds = new Set(item.signals.map((signal) => signal.kind));
    const asked = kinds.has("review-requested");
    const got = item.yours && [...kinds].some((kind) => reviewed.has(kind));

    if (!asked && !got) return [];

    return [
      {
        kind: asked ? "review-requested" : "review-received",
        title: item.title,
        repo: item.repo,
        url: item.url,
        at: item.changedAt,
        detail: asked
          ? "review requested"
          : kinds.has("changes-requested")
            ? "changes requested"
            : "approved",
        excerpt: null,
        run: null,
        stack: item.stack,
        priority: priority.has(lower(item.repo)),
      },
    ];
  });

  return [...failures, ...reverts, ...reviews].toSorted(
    (a, b) =>
      Number(b.stack) - Number(a.stack) ||
      Number(b.priority) - Number(a.priority) ||
      b.at - a.at,
  );
};

/**
 * Upkeep's own changes by repository, as one folded line each, from the
 * runs that pushed them since the repository's context's `from`.
 */
const automationOf = (
  changes: ReadonlyArray<UpkeepChange>,
  fromOf: (repo: string) => number,
) => {
  const byRepo = new Map<
    string,
    { repo: string; runs: Set<string>; count: number }
  >();

  for (const change of changes) {
    if (change.at < fromOf(change.repo)) continue;

    const kept = byRepo.get(lower(change.repo)) ?? {
      repo: change.repo,
      runs: new Set<string>(),
      count: 0,
    };

    kept.runs.add(change.run);
    kept.count += 1;
    byRepo.set(lower(change.repo), kept);
  }

  return [...byRepo.values()].map((each): Domain.CatchUpAutomation => ({
    repo: each.repo,
    count: each.count,
    runs: [...each.runs],
  }));
};

/** Put the page together from what was read. */
export const catchUpPage = (input: CatchUpInput): Domain.CatchUp => {
  const workSites = input.rules?.workSites ?? [];
  const areas = areasOf(input.rules, input.tracked, input.consumers);

  const fromOf = (repo: string) => input.from[contextOf(repo, workSites)];

  const placements = new Map(
    input.placements.map((placement) => [
      `${placement.key}\u0000${placement.area}`,
      placement,
    ]),
  );

  const known = new Set(input.groups.map((group) => group.key));

  // Each group keeps only what people did since its context's start
  const groups = [
    ...input.groups,
    ...hitsOf(input.placements, known, input.login),
  ].flatMap((group) => {
    const from = fromOf(repoOf(group));

    const items = group.items.filter(
      (item) => item.at >= from && !isBotTalk(item),
    );

    return group.lastAt < from || (group.items.length > 0 && items.length === 0)
      ? []
      : [
          {
            key: group.key,
            subject: group.subject,
            lastAt: group.lastAt,
            items,
            more: group.more,
          },
        ];
  });

  const dropped = new Map<string, number>();
  const bySection = new Map<string, Array<Domain.CatchUpGroup>>();

  // Search hits the worker left out count against their area, as groups do
  for (const placement of input.placements) {
    const subject = placement.subject;

    if (
      subject === null ||
      placement.keep ||
      known.has(placement.key) ||
      placement.at < fromOf(subject.key.split("#")[0] ?? "")
    )
      continue;

    dropped.set(placement.area, (dropped.get(placement.area) ?? 0) + 1);
  }

  for (const group of groups) {
    const placed = placeGroup(group, areas, placements, dropped);

    bySection.set(placed.section, [
      ...(bySection.get(placed.section) ?? []),
      {
        ...group,
        repo: repoOf(group),
        unchecked: "unchecked" in placed && placed.unchecked,
      },
    ]);
  }

  const automation = automationOf(input.changes, fromOf);

  // An area shows for what others changed; what Upkeep pushed alone doesn't
  // make one, so its line goes to Everything else instead
  const shown = new Set(
    areas
      .filter(
        (area) =>
          (bySection.get(area.id)?.length ?? 0) > 0 ||
          (dropped.get(area.id) ?? 0) > 0,
      )
      .map((area) => area.id),
  );

  const areaOfRepo = (repo: string) => {
    const id = areas.find((area) =>
      area.repos.some((each) => lower(each) === lower(repo)),
    )?.id;

    return id !== undefined && shown.has(id) ? id : "other";
  };

  const section = (
    id: string,
    title: string,
    context: Domain.CatchUpContext | null,
    kind: Domain.CatchUpSection["kind"],
  ): Domain.CatchUpSection => ({
    id,
    title,
    context,
    kind,
    groups: (bySection.get(id) ?? []).toSorted((a, b) => b.lastAt - a.lastAt),
    automation:
      kind === "dependencies"
        ? []
        : automation.filter((each) => areaOfRepo(each.repo) === id),
    dropped: dropped.get(id) ?? 0,
  });

  const workTime = input.attention.workTime;
  const first: Domain.CatchUpContext = workTime === false ? "personal" : "work";

  const rank = (area: Domain.CatchUpArea) => (area.context === first ? 0 : 1);

  const sections = [
    ...areas
      .toSorted((a, b) => rank(a) - rank(b))
      .map((area) => section(area.id, area.name, area.context, "area")),
    section("other", "Everything else", null, "other"),
    section("dependencies", "Dependencies", null, "dependencies"),
  ].filter(
    (each) =>
      each.groups.length > 0 || each.automation.length > 0 || each.dropped > 0,
  );

  return {
    marks: input.marks,
    from: input.from,
    workTime,
    now: needsNow(input),
    sections,
    sorting: input.sorting,
    unsorted: input.rules === null,
    at: input.now,
  };
};
