/**
 * What the Issues and PRs sheet works out from its list, kept apart from the
 * element so it can be property-tested: which scope an item is in, the groups
 * the list draws (a coordinator's own repositories, what needs the person, the
 * repositories, then crossover, hidden and hidden forever),
 * the neighbours "Go through" steps between, one change applied to the list,
 * and how GitHub's colours, approvals and merges are put to the person.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";
import {
  type MergeMethod,
  order,
  type PullRequestChange,
  type PullRequestDetail,
  type PullRequestItem,
  type Scope,
  type Section,
  sections,
  signalLabel,
  type SignalKind,
} from "@upkeep/api/pull-requests";
import { Match } from "effect";
import { holdersOf } from "../chat/by-repository.ts";

export type GroupId = Section | "crossover" | "hidden" | "hidden-forever";

/** The groups in the order they draw: the sections, then what is set aside. */
export const groupIds: ReadonlyArray<GroupId> = [
  ...sections,
  "crossover",
  "hidden",
  "hidden-forever",
];

export const groupHeading: Readonly<Record<GroupId, string>> = {
  "needs-you": "Needs you",
  approve: "Ready to approve",
  decide: "Needs a decision",
  review: "Needs your review",
  blocked: "Blocked",
  stale: "Going stale",
  waiting: "Waiting on others",
  backlog: "Your backlog",
  watching: "Watching",
  shepherd: "Shepherd is on it",
  crossover: "Crossover",
  hidden: "Hidden",
  "hidden-forever": "Hidden forever",
};

export const groupHelp: Readonly<Record<GroupId, string>> = {
  "needs-you":
    "Reviews asked of you, changes requested, replies, mentions, and yours ready to merge",
  approve:
    "Others' pull requests you can merge, approved or recommended by Copilot from a maintainer or for agreed work, with checks passing and nothing open",
  decide:
    "Others' pull requests clear to review whose write-up says a maintainer's call comes first, such as a new feature with no agreed spec",
  review:
    "Others' pull requests you can merge that are clear to review: checks passing, no conflicts and no open threads",
  blocked:
    "Your pull requests with failing checks, conflicts, or an Upkeep run waiting",
  stale: "Yours, where others took part, with no activity from anyone lately",
  waiting: "Yours, where others took part and the next move is theirs",
  backlog: "Your drafts, and your issues nobody else has taken part in",
  watching:
    "Open on tracked repositories or involving you, with nothing asked of you",
  shepherd:
    "Pull requests Shepherd looks after: it fixes what comes in and asks you when it needs you",
  crossover: "Personal work that touches work, set aside while you're on Work",
  hidden: "Hidden until anything about them changes",
  "hidden-forever": "Hidden for good, through every change",
};

/** The groups that start folded away. */
export const foldedGroups: ReadonlySet<GroupId> = new Set([
  "backlog",
  "watching",
  "shepherd",
  "crossover",
  "hidden",
  "hidden-forever",
]);

type Sided = Pick<PullRequestItem, "work" | "crossover">;

/** What the sheet holds of one item's detail, as `needsRead` asks about it. */
export type HeldDetail =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "ready";
      readonly refreshing: boolean;
      /** The list item's fingerprint the read was started for. */
      readonly asked: string;
      readonly state: { readonly detail: { readonly fingerprint: string } };
    };

/**
 * Whether an item's detail is to be read now. Once per change of the list
 * item's fingerprint: not while a read is out, not for one failed (only by
 * asking), and not again for a fingerprint already asked for, even when what
 * came back carries another, which would otherwise read again on every draw.
 */
export const needsRead = (
  held: HeldDetail | undefined,
  fingerprint: string,
  fresh: boolean,
) => {
  if (held === undefined) return true;

  if (held.kind === "loading") return false;

  if (held.kind === "failed") return fresh;

  if (held.refreshing) return false;

  return (
    fresh ||
    (held.asked !== fingerprint &&
      held.state.detail.fingerprint !== fingerprint)
  );
};

/** Whether an item shows in a scope; crossover, personal work that touches work, shows under Work too. */
export const inScope = (item: Sided, scope: Scope) =>
  scope === "all" ||
  (scope === "work" ? item.work || item.crossover : !item.work);

/** Whether an item is crossover set aside under Work, out of its section. */
export const aside = (item: Sided, scope: Scope) =>
  scope === "work" && item.crossover && !item.work;

/** Where an item draws: hidden forever wherever the scope is, hidden and crossover in their own groups, else its section. */
export const groupOf = (item: PullRequestItem, scope: Scope): GroupId => {
  if (item.hiddenForever) return "hidden-forever";

  if (item.hidden) return "hidden";

  return aside(item, scope) ? "crossover" : item.section;
};

export type Kind = PullRequestItem["kind"];

export const kinds: ReadonlyArray<Kind> = ["pull", "issue", "notification"];

/** What narrows the list. */
export interface Filters {
  readonly scope: Scope;
  readonly query: string;
  readonly repo: string | undefined;
  readonly label: string | undefined;
  /** Any number at once, and every kind while none is chosen. */
  readonly kinds: ReadonlyArray<Kind>;
}

export const refOf = (item: Pick<PullRequestItem, "repo" | "number">) =>
  `${item.repo}${item.number === null ? "" : `#${item.number}`}`;

const matches = (item: PullRequestItem, query: string) => {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");

  if (words.length === 0) return true;

  const text = [
    item.title,
    refOf(item),
    item.author ?? "",
    ...item.labels,
    item.section,
  ]
    .join(" ")
    .toLowerCase();

  return words.every((word) => text.includes(word));
};

/** Whether the filters let an item through; one hidden for good shows in every scope. */
const passes = (item: PullRequestItem, filters: Filters) =>
  (item.hiddenForever || inScope(item, filters.scope)) &&
  (filters.repo === undefined || item.repo === filters.repo) &&
  (filters.label === undefined || item.labels.includes(filters.label)) &&
  (filters.kinds.length === 0 || filters.kinds.includes(item.kind)) &&
  matches(item, filters.query);

/** How many items a choice would show with the other filters as they are, hidden ones apart. */
export const countOf = (
  items: ReadonlyArray<PullRequestItem>,
  filters: Filters,
  choice: Partial<Filters>,
) => {
  const chosen = { ...filters, ...choice };

  return items.filter(
    (item) => !item.hidden && !item.hiddenForever && passes(item, chosen),
  ).length;
};

/** The repositories and labels of what the scope shows, most items first, for the filter pickers. */
export const facetsOf = (
  items: ReadonlyArray<PullRequestItem>,
  scope: Scope,
) => {
  const inside = items.filter(
    (item) => item.hiddenForever || inScope(item, scope),
  );

  const counted = (values: ReadonlyArray<string>) =>
    [...Map.groupBy(values, (value) => value)]
      .map(([value, found]) => ({ value, count: found.length }))
      .toSorted((a, b) => b.count - a.count || a.value.localeCompare(b.value));

  return {
    repos: counted(inside.map((item) => item.repo)),
    labels: counted(inside.flatMap((item) => item.labels)),
  };
};

export interface Group {
  /** A section, one repository (`mine:` for the coordinator's own), or the repositories with one quiet item. */
  readonly id: GroupId | `repo:${string}` | `mine:${string}` | "lone";
  readonly heading: string;
  /** The band drawn over it, where one starts. */
  readonly band?: string;
  readonly items: ReadonlyArray<PullRequestItem>;
}

/** The coordinator whose chat the sheet was opened over, and what's its own. */
export interface Mine {
  readonly name: string;
  readonly has: (item: Pick<PullRequestItem, "repo" | "labels">) => boolean;
}

/**
 * `undefined` for one that holds no repositories, such as General, which the
 * routing rule otherwise gives everything nobody else has.
 */
export const mineOf = (
  coordinators: ReadonlyArray<Coordinator>,
  id: CoordinatorId | undefined,
): Mine | undefined => {
  const found = coordinators.find((each) => each.id === id);

  if (found === undefined) return undefined;

  const { repos, ownerGlobs, paths } = found.remit;

  if (repos.length + ownerGlobs.length + paths.length === 0) return undefined;

  const holders = holdersOf(coordinators);

  return {
    name: found.name,
    has: (item) => holders(item.repo, item.labels).includes(found.id),
  };
};

/** The sections drawn above the repositories, across all of them. */
const liftedIds: ReadonlyArray<GroupId> = ["needs-you", "approve", "decide"];

/** What's drawn under the repositories, out of the way. */
const asideIds: ReadonlyArray<GroupId> = [
  "shepherd",
  "crossover",
  "hidden",
  "hidden-forever",
];

/** How a group sorts: a section by its own order, what is set aside by the newest activity. */
const orderOf = (id: GroupId) =>
  order(
    id === "crossover" || id === "hidden" || id === "hidden-forever"
      ? "waiting"
      : id,
  );

const rankOf = (item: PullRequestItem) => sections.indexOf(item.section);

/** By section, then by that section's own order. */
const pressing = (a: PullRequestItem, b: PullRequestItem) =>
  rankOf(a) - rankOf(b) || order(a.section)(a, b);

/** A group for each repository, the one with the most pressing item first. */
const repositories = (
  items: ReadonlyArray<PullRequestItem>,
  whose: "repo" | "mine",
): ReadonlyArray<Group> =>
  [...Map.groupBy(items.toSorted(pressing), (item) => item.repo)].map(
    ([repo, found]) => ({
      id: `${whose}:${repo}`,
      heading: repo,
      items: found,
    }),
  );

const banded = (
  groups: ReadonlyArray<Group>,
  band: string,
): ReadonlyArray<Group> =>
  groups.map((group, index) => (index === 0 ? { ...group, band } : group));

/** Whether anything but the scope narrows the list, which then shows everything that matches. */
export const narrowed = (filters: Filters) =>
  filters.query !== "" ||
  filters.repo !== undefined ||
  filters.label !== undefined ||
  filters.kinds.length > 0;

/**
 * The issues shown under a pull request's row instead of on rows of their
 * own: those a listed pull request closes, where that pull request is at least
 * as pressing and doesn't take the issue out of a coordinator's repositories.
 * One hidden or set aside keeps its own row, and none is left to a pull
 * request that is.
 */
const foldedIssues = (
  items: ReadonlyArray<PullRequestItem>,
  scope: Scope,
  mine: Mine | undefined,
): ReadonlySet<string> => {
  const live = items.filter((item) => groupOf(item, scope) === item.section);
  const pulls = live.filter((item) => item.kind === "pull");

  const takes = (pull: PullRequestItem, issue: PullRequestItem) =>
    rankOf(pull) <= rankOf(issue) &&
    (mine?.has(issue) !== true || mine.has(pull)) &&
    pull.links?.some((link) => link.url === issue.url) === true;

  return new Set(
    live.flatMap((issue) =>
      issue.kind === "issue" && pulls.some((pull) => takes(pull, issue))
        ? [issue.url]
        : [],
    ),
  );
};

/**
 * The list under the filters, every item in one group or folded under its pull
 * request, and empty groups left out:
 * what needs the person across repositories, then everything else by
 * repository, then what's set aside. A coordinator's own repositories come
 * before all of it, whole.
 */
export const groupsOf = (
  items: ReadonlyArray<PullRequestItem>,
  filters: Filters,
  mine?: Mine,
): ReadonlyArray<Group> => {
  const matched = items.filter((item) => passes(item, filters));

  const under = foldedIssues(matched, filters.scope, mine);
  const shown = matched.filter((item) => !under.has(item.url));

  const placed = Map.groupBy(shown, (item) => groupOf(item, filters.scope));

  // What's neither hidden nor set aside as crossover
  const live = shown.filter(
    (item) => groupOf(item, filters.scope) === item.section,
  );

  const own = live.filter((item) => mine?.has(item) === true);
  const held = new Set(own.map((item) => item.url));

  const sectioned = (ids: ReadonlyArray<GroupId>): ReadonlyArray<Group> =>
    ids.flatMap((id) => {
      const found = (placed.get(id) ?? []).filter(
        (item) => !held.has(item.url),
      );

      return found.length === 0
        ? []
        : [
            {
              id,
              heading: groupHeading[id],
              items: found.toSorted(orderOf(id)),
            },
          ];
    });

  const repos = repositories(
    live.filter(
      (item) =>
        !held.has(item.url) &&
        item.section !== "shepherd" &&
        !liftedIds.includes(item.section),
    ),
    "repo",
  );

  // One quiet item doesn't earn a heading of its own
  const lone = narrowed(filters)
    ? []
    : repos.filter(
        (group) =>
          group.items.length === 1 &&
          group.items.every(
            (item) => rankOf(item) > sections.indexOf("review"),
          ),
      );

  const byRepository: ReadonlyArray<Group> = [
    ...repos.filter((group) => !lone.includes(group)),
    ...(lone.length === 0
      ? []
      : [
          {
            id: "lone" as const,
            heading: "Repositories with one quiet item",
            items: lone.flatMap((group) => group.items),
          },
        ]),
  ];

  const lifted = sectioned(liftedIds);

  const everywhere = [
    ...lifted,
    ...(lifted.length === 0
      ? byRepository
      : banded(byRepository, "By repository")),
    ...sectioned(asideIds),
  ];

  return mine === undefined || own.length === 0
    ? everywhere
    : [
        ...banded(repositories(own, "mine"), `${mine.name}'s repositories`),
        ...banded(everywhere, "Everywhere else"),
      ];
};

/** How many of a group's rows show before "Show more"; narrowing shows them all. */
export const rowsAtFirst = (group: Group, filters: Filters) => {
  const cap = group.id.startsWith("mine:")
    ? 8
    : group.id.startsWith("repo:")
      ? group.items.every((item) => rankOf(item) >= sections.indexOf("backlog"))
        ? 3
        : 5
      : group.id === "lone"
        ? 5
        : undefined;

  // A button for a single row would take the row's own room
  return cap === undefined || narrowed(filters) || group.items.length <= cap + 1
    ? group.items.length
    : cap;
};

/**
 * Whether a group starts folded away: the folded sections, and a repository
 * where everything is only watched, unless a kind is chosen.
 */
export const startsFolded = (group: Group, filters: Filters) => {
  const section = groupIds.find((id) => id === group.id);

  return section === undefined
    ? filters.kinds.length === 0 &&
        group.id.startsWith("repo:") &&
        group.items.every((item) => item.section === "watching")
    : foldedGroups.has(section);
};

export type Tone =
  "warning" | "success" | "important" | "info" | "danger" | "neutral";

/** What a row says it needs, and the signal that already says so, `undefined` for one that needs nothing. */
export const needOf = (
  item: Pick<PullRequestItem, "section" | "signals">,
):
  | {
      readonly text: string;
      readonly tone: Tone;
      readonly signal: SignalKind | undefined;
    }
  | undefined => {
  const need = (text: string, tone: Tone, signal?: SignalKind) => ({
    text,
    tone,
    signal,
  });

  return Match.value(item.section).pipe(
    Match.when("needs-you", () => {
      const first = item.signals.find(
        (signal) => signal.kind !== "draft" && signal.kind !== "unread",
      );

      if (first === undefined) return need("Needs you", "warning");

      const words = signalLabel[first.kind];
      const text = `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

      return need(
        first.detail === null ? text : `${text} (${first.detail})`,
        "warning",
        first.kind,
      );
    }),
    Match.when("approve", () =>
      need("Ready to approve", "success", "approvable"),
    ),
    Match.when("decide", () => need("Needs a decision", "important")),
    Match.when("review", () => need("To review", "info", "reviewable")),
    Match.when("blocked", () => need("Blocked", "danger")),
    Match.when("stale", () => need("Going stale", "warning")),
    Match.when("waiting", () => need("Waiting", "neutral")),
    Match.when("shepherd", () => need("Shepherd", "info")),
    Match.whenOr("backlog", "watching", () => undefined),
    Match.exhaustive,
  );
};

/** What a repository's heading says is in it to act on. */
export const summaryOf = (items: ReadonlyArray<PullRequestItem>) => {
  const count = (section: Section) =>
    items.filter((item) => item.section === section).length;

  const needs = count("needs-you");

  return (
    [
      {
        count: needs,
        text: `${needs} need${needs === 1 ? "s" : ""} you`,
        tone: "warning",
      },
      {
        count: count("approve"),
        text: `${count("approve")} to approve`,
        tone: "success",
      },
      {
        count: count("review"),
        text: `${count("review")} to review`,
        tone: "info",
      },
    ] as const
  ).filter((each) => each.count > 0);
};

/** One change to the list: an item written over its earlier self or added, or removed. */
export const applyChange = (
  items: ReadonlyArray<PullRequestItem>,
  change: PullRequestChange,
): ReadonlyArray<PullRequestItem> =>
  Match.value(change).pipe(
    Match.tags({
      Upsert: ({ item: upserted }) => {
        const at = items.findIndex((item) => item.url === upserted.url);

        return at === -1
          ? [...items, upserted]
          : items.map((item, index) => (index === at ? upserted : item));
      },
      Remove: ({ url }) =>
        items.some((item) => item.url === url)
          ? items.filter((item) => item.url !== url)
          : items,
      Collecting: () => items,
      Collected: () => items,
    }),
    Match.exhaustive,
  );

/** The repository and label filters that still exist in a scope, so a switch never leaves one the new scope can't show. */
export const keptFilters = (
  items: ReadonlyArray<PullRequestItem>,
  scope: Scope,
  repo: string | undefined,
  label: string | undefined,
) => {
  const facets = facetsOf(items, scope);

  return {
    repo: facets.repos.some((each) => each.value === repo) ? repo : undefined,
    label: facets.labels.some((each) => each.value === label)
      ? label
      : undefined,
  };
};

/** Something a step lands on: an item of the sheet or a pull request Shepherd looks after that isn't on it. */
export interface Step {
  readonly url: string;
  readonly title: string;
}

/** Where an item stands among its group's, with the ones either side of it. */
export interface Neighbours {
  readonly group: Group["id"];
  readonly heading: string;
  /** One-based. */
  readonly at: number;
  readonly total: number;
  readonly previous: Step | undefined;
  readonly next: Step | undefined;
}

/** `url`'s neighbours among the pull requests Shepherd's view lists, `undefined` when it isn't one. */
export const neighboursAmong = (
  steps: ReadonlyArray<Step>,
  url: string | undefined,
): Neighbours | undefined => {
  const index = steps.findIndex((step) => step.url === url);

  return index === -1
    ? undefined
    : {
        group: "shepherd",
        heading: "Shepherd",
        at: index + 1,
        total: steps.length,
        previous: steps[index - 1],
        next: steps[index + 1],
      };
};

/** `url`'s neighbours in the group that holds it, `undefined` when none does. */
export const neighboursOf = (
  groups: ReadonlyArray<Group>,
  url: string | undefined,
): Neighbours | undefined => {
  for (const group of groups) {
    const index = group.items.findIndex((item) => item.url === url);

    if (index !== -1)
      return {
        group: group.id,
        heading: group.heading,
        at: index + 1,
        total: group.items.length,
        previous: group.items[index - 1],
        next: group.items[index + 1],
      };
  }

  return undefined;
};

/** Each of Upkeep's signals' tone as a GitHub label colour, so they draw as the same pills as GitHub's labels. */
export const signalColors: Readonly<Record<SignalKind, string>> = {
  "review-requested": "0969da",
  "changes-requested": "bf8700",
  unresolved: "bf8700",
  "new-comment": "0969da",
  mentioned: "0969da",
  "failing-checks": "cf222e",
  conflicts: "cf222e",
  upkeep: "bf8700",
  approved: "1a7f37",
  ready: "1a7f37",
  draft: "6e7781",
  unread: "8250df",
  approvable: "1a7f37",
  reviewable: "0969da",
};

/** GitHub's grey for a label it has no colour for. */
export const plainLabel = "ededed";

/**
 * A label's colours as GitHub draws them: its own colour as the fill on a
 * light theme, with dark or white text to read on it, and a tint with a
 * lighter text on a dark one.
 */
export const labelStyle = (color: string) => {
  const hex = /^[0-9a-f]{6}$/i.test(color) ? color : plainLabel;

  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((at) =>
    Number.parseInt(hex.slice(at, at + 2), 16),
  );

  const light = (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;

  return `--label: #${hex}; --label-ink: ${light ? "#1f2328" : "#ffffff"}`;
};

/** GitHub's word for a pull request's review decision. */
export const reviewWords: ReadonlyMap<string, string> = new Map([
  ["APPROVED", "Approved"],
  ["CHANGES_REQUESTED", "Changes requested"],
  ["REVIEW_REQUIRED", "Review required"],
]);

/** Whether a pull request's checks passed, failed or are still going. */
export const checksTone = (state: string) => {
  if (state === "SUCCESS") return "pass";

  return state === "FAILURE" || state === "ERROR" ? "fail" : "pending";
};

/** How long Approve waits for an Undo before it's sent. */
export const undoMs = 5000;

/** How GitHub marks an author who maintains the repository, whose pull request gets a plain approval to start with. */
const maintainers: ReadonlySet<string> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

/** What an approval can say, as templates: `{author}` is the pull request's author. */
export const approvalTemplates = [
  { label: "Plain", text: "" },
  { label: "Thanks", text: "Thanks @{author}!" },
  {
    label: "Thanks, tested",
    text: "Thanks @{author}! Tested on a dev instance: ",
  },
  { label: "Tested", text: "Tested on a dev instance: " },
] as const;

export const fillTemplate = (text: string, author: string | null) =>
  text.replaceAll("{author}", author ?? "");

/** What an approval starts as: plain for a maintainer, thanks for anyone else. */
export const startingApproval = (
  item: Pick<PullRequestItem, "author">,
  authorAssociation: string | null | undefined,
) =>
  item.author === null || maintainers.has(authorAssociation ?? "MEMBER")
    ? approvalTemplates[0].text
    : fillTemplate(approvalTemplates[1].text, item.author);

/** The ways to merge, squash first as the default. */
export const mergeWays: ReadonlyArray<{
  readonly value: MergeMethod;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "squash",
    label: "Squash and merge",
    description:
      "Its commits become one on the base branch, now if it's ready, or once it is",
  },
  {
    value: "merge",
    label: "Merge commit",
    description:
      "Its commits join the base branch with a merge commit, now if it's ready, or once it is",
  },
  {
    value: "rebase",
    label: "Rebase and merge",
    description:
      "Its commits are replayed onto the base branch, now if it's ready, or once it is",
  },
];

/** The ways its repository allows, squash first; every way before its detail is read. */
export const waysFor = (
  detail: Pick<PullRequestDetail, "mergeMethods"> | null,
) =>
  mergeWays.filter(
    (way) => detail === null || detail.mergeMethods.includes(way.value),
  );

/** What stops GitHub merging it at all, which no approval changes. */
export const mergeBlock = (
  item: Pick<PullRequestItem, "signals">,
  detail: Pick<PullRequestDetail, "mergeable"> | null,
) => {
  if (detail?.mergeable === "CONFLICTING")
    return "It conflicts with its base branch, so GitHub can't merge it";

  return item.signals.some((signal) => signal.kind === "draft")
    ? "It's a draft, so GitHub can't merge it"
    : null;
};

/** One thing done to an item this visit. */
export interface Done {
  readonly url: string;
  readonly title: string;
  /** Absent until the server has said yes, while the trail only shows how it stands. */
  readonly did?: string;
}

/** The trail with `entry` newest first, over any earlier one for the same item. */
export const remember = (trail: ReadonlyArray<Done>, entry: Done) => [
  entry,
  ...trail.filter((each) => each.url !== entry.url),
];

export const forget = (trail: ReadonlyArray<Done>, url: string) =>
  trail.filter((each) => each.url !== url);

/** Whether a key press is typing, which shouldn't step between items. */
export const typing = (event: KeyboardEvent) =>
  event
    .composedPath()
    .some(
      (target) =>
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT"),
    );

/**
 * The sheet's item for a page's address, however it was asked for: a pull
 * request's answers to `/issues/N` too, and GitHub reads repository names
 * without case.
 */
export const keptFor = <A extends Pick<PullRequestItem, "url">>(
  items: ReadonlyArray<A>,
  url: string,
): A | undefined => {
  const asked = url.toLowerCase();
  const asPull = asked.replace(/\/issues\/(\d+)$/, "/pull/$1");

  return (
    items.find((item) => item.url === url) ??
    items.find((item) => {
      const kept = item.url.toLowerCase();

      return kept === asked || kept === asPull;
    })
  );
};

/** An address as a link, only when it's a web address, so nothing taken from the page's own address can run script. */
export const linkOf = (address: string): string | undefined =>
  /^https?:\/\//i.test(address) ? address : undefined;
