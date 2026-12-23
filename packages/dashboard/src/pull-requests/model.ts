/**
 * What the Pull requests sheet works out from its list, kept apart from the
 * element so it can be property-tested: which scope an item is in, the groups
 * the list draws (the sections, then crossover, hidden and hidden forever),
 * the neighbours "Go through" steps between, one change applied to the list,
 * and how GitHub's colours, approvals and merges are put to the person.
 */
import {
  type MergeMethod,
  order,
  type PullRequestChange,
  type PullRequestDetail,
  type PullRequestItem,
  type Scope,
  type Section,
  sections,
  type SignalKind,
} from "@upkeep/api/pull-requests";
import { Match } from "effect";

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

/** What narrows the list. */
export interface Filters {
  readonly scope: Scope;
  readonly query: string;
  readonly repo: string | undefined;
  readonly label: string | undefined;
  readonly kind: PullRequestItem["kind"] | undefined;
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

/** The items a scope shows without the other filters, hidden ones apart, for the tabs' counts. */
export const scopeCounts = (items: ReadonlyArray<PullRequestItem>) => {
  const live = items.filter((item) => !item.hidden && !item.hiddenForever);

  return {
    work: live.filter((item) => inScope(item, "work")).length,
    personal: live.filter((item) => inScope(item, "personal")).length,
    all: live.length,
  };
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
  readonly id: GroupId;
  readonly items: ReadonlyArray<PullRequestItem>;
}

/** How a group sorts: a section by its own order, what is set aside by the newest activity. */
const orderOf = (id: GroupId) =>
  order(
    id === "crossover" || id === "hidden" || id === "hidden-forever"
      ? "waiting"
      : id,
  );

/** The groups under the filters, each sorted, empty ones left out. */
export const groupsOf = (
  items: ReadonlyArray<PullRequestItem>,
  filters: Filters,
): ReadonlyArray<Group> => {
  const shown = items.filter(
    (item) =>
      (item.hiddenForever || inScope(item, filters.scope)) &&
      (filters.repo === undefined || item.repo === filters.repo) &&
      (filters.label === undefined || item.labels.includes(filters.label)) &&
      (filters.kind === undefined || item.kind === filters.kind) &&
      matches(item, filters.query),
  );

  const placed = Map.groupBy(shown, (item) => groupOf(item, filters.scope));

  return groupIds.flatMap((id) => {
    const found = placed.get(id);

    return found === undefined
      ? []
      : [{ id, items: found.toSorted(orderOf(id)) }];
  });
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
  readonly group: GroupId | "shepherd";
  /** One-based. */
  readonly at: number;
  readonly total: number;
  readonly previous: Step | undefined;
  readonly next: Step | undefined;
}

/** `url`'s neighbours among the pull requests Shepherd's tab lists, `undefined` when it isn't one. */
export const neighboursAmong = (
  steps: ReadonlyArray<Step>,
  url: string | undefined,
): Neighbours | undefined => {
  const index = steps.findIndex((step) => step.url === url);

  return index === -1
    ? undefined
    : {
        group: "shepherd",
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
        at: index + 1,
        total: group.items.length,
        previous: group.items[index - 1],
        next: group.items[index + 1],
      };
  }

  return undefined;
};

/** The first item of a group, where "Go through" starts. */
export const firstOf = (groups: ReadonlyArray<Group>, id: GroupId) =>
  groups.find((group) => group.id === id)?.items[0];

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
