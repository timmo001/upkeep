/**
 * What the Attention page and an item's own page share: the sections in the
 * order they show and each one's order of items, so moving to the next item
 * goes down the list as it reads, and the GitHub colours of labels, reviews
 * and checks.
 */
import { Domain } from "@upkeep/api";
import { phBookBookmark } from "./icons.ts";
import { octCheck, octDotFill, octX } from "./octicons.ts";

/** The sections in the order they show, each with what it means. */
export const sections: ReadonlyArray<{
  readonly id: Exclude<
    Domain.AttentionSection,
    "backlog" | "watching" | "shepherd"
  >;
  readonly heading: string;
  readonly description: string;
}> = [
  {
    id: "needs-you",
    heading: "Needs you",
    description:
      "Reviews asked of you, changes requested, replies, mentions, and yours ready to merge",
  },
  {
    id: "approve",
    heading: "Ready to approve",
    description:
      "Others' pull requests you can merge, approved or recommended by Copilot from a maintainer or for agreed work, with checks passing and nothing open",
  },
  {
    id: "decide",
    heading: "Needs a decision",
    description:
      "Others' pull requests clear to review whose write-up says a maintainer's call comes first, such as a new feature with no agreed spec",
  },
  {
    id: "review",
    heading: "Needs your review",
    description:
      "Others' pull requests you can merge that are clear to review: checks passing, no conflicts and no open threads",
  },
  {
    id: "blocked",
    heading: "Blocked",
    description:
      "Your pull requests with failing checks, conflicts, or an Upkeep run waiting",
  },
  {
    id: "stale",
    heading: "Going stale",
    description:
      "Yours, where others took part, with no activity from anyone lately",
  },
  {
    id: "waiting",
    heading: "Waiting on others",
    description: "Yours, where others took part and the next move is theirs",
  },
];

/** The sections folded away, with what each means. */
export const folded: ReadonlyArray<{
  readonly id: Extract<
    Domain.AttentionSection,
    "backlog" | "watching" | "shepherd"
  >;
  readonly heading: string;
  readonly description: string;
}> = [
  {
    id: "shepherd",
    heading: "Shepherd is on it",
    description:
      "Pull requests Shepherd looks after: it fixes what comes in and asks you in the Inbox when it needs you",
  },
  {
    id: "backlog",
    heading: "Your backlog",
    description: "Your drafts, and your issues nobody else has taken part in",
  },
  {
    id: "watching",
    heading: "Watching",
    description:
      "Open on tracked repositories or involving you, with nothing asked of you",
  },
];

/**
 * A repository's last part as a name, for one no list names, such as `Core`
 * for `home-assistant/core`.
 */
const tidyName = (repo: string) =>
  (repo.split("/").at(-1) ?? repo)
    .split(/[-_]/)
    .filter((word) => word !== "")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");

/**
 * What an item calls its repository: the worker's `names` list's name for
 * it, the name or title it's tracked by, or its own name tidied.
 */
export const workspaceName = (
  item: Domain.AttentionItem,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
) => {
  const found = tracked.find(
    (each) => each.repo.toLowerCase() === item.repo.toLowerCase(),
  );

  return item.workspace ?? found?.name ?? found?.title ?? tidyName(item.repo);
};

/**
 * Upkeep's own repository, always offered as a place to start an agent, so
 * it can move or sort issues with Upkeep's tools at hand.
 */
const upkeepRepo = "timmo001/upkeep";

/**
 * Where an agent can start on an item, as a picker's options: its own
 * repository first, as suggested, then Upkeep, to move or sort issues from,
 * then every other tracked repository, by name.
 */
export const placesFor = (
  repo: string | undefined,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
) => {
  const suggested = repo === undefined ? [] : [repo];

  const nameOf = (name: string) => {
    const found = tracked.find(
      (each) => each.repo.toLowerCase() === name.toLowerCase(),
    );

    return found?.name ?? found?.title ?? name;
  };

  const taken = new Set(suggested.map((name) => name.toLowerCase()));
  const upkeep = taken.has(upkeepRepo) ? [] : [upkeepRepo];

  const others = tracked
    .flatMap(({ repo: name }) =>
      taken.has(name.toLowerCase()) || name.toLowerCase() === upkeepRepo
        ? []
        : [name],
    )
    .toSorted((a, b) => nameOf(a).localeCompare(nameOf(b)));

  const place = (name: string, group: string, description?: string) => ({
    value: name,
    label: nameOf(name),
    description: description ?? (nameOf(name) === name ? undefined : name),
    icon: phBookBookmark,
    group,
  });

  return [
    ...suggested.map((name) => place(name, "Suggested")),
    ...upkeep.map((name) =>
      place(name, "Upkeep", "Move or sort the issues from here"),
    ),
    ...others.map((name) => place(name, "Tracked repositories")),
  ];
};

/** A section's heading, as the page names it. */
export const sectionHeading = (section: Domain.AttentionSection) =>
  [...sections, ...folded].find((each) => each.id === section)?.heading ??
  section;

/** Where an item's status label puts it: most pressing first, none mid-way. */
const statusRank = (item: Domain.AttentionItem) => {
  const status = Domain.statusOf(item.labels);

  return status === null
    ? Domain.statusLabels.indexOf("blocked") - 0.5
    : Domain.statusLabels.indexOf(status);
};

/** Where an item comes by its priority label, those without one last. */
const priorityRank = (item: Domain.AttentionItem) =>
  item.priority ?? Number.MAX_SAFE_INTEGER;

/** A maintainer's approval ahead of Copilot's recommendation alone. */
const approvedRank = (item: Domain.AttentionItem) =>
  item.signals.some(
    (signal) => signal.kind === "approvable" && signal.detail === "approved",
  )
    ? 0
    : 1;

/**
 * Most recent first, except stale items, which show the longest quiet first,
 * the backlog, which goes by status label first, and the review queue, which
 * goes by priority label, then approvals ahead of Copilot's recommendations.
 */
export const order =
  (section: Domain.AttentionSection) =>
  (a: Domain.AttentionItem, b: Domain.AttentionItem) => {
    if (section === "stale") return a.activityAt - b.activityAt;

    if (section === "approve" || section === "decide" || section === "review") {
      return (
        priorityRank(a) - priorityRank(b) ||
        approvedRank(a) - approvedRank(b) ||
        b.activityAt - a.activityAt
      );
    }

    if (section === "backlog") {
      return statusRank(a) - statusRank(b) || b.activityAt - a.activityAt;
    }

    return b.activityAt - a.activityAt;
  };

/** Each of Upkeep's signals' tone, as a chip shows it. */
export const tones: Record<Domain.SignalKind, string> = {
  "review-requested": "accent",
  "changes-requested": "warning",
  unresolved: "warning",
  "new-comment": "accent",
  mentioned: "accent",
  "failing-checks": "danger",
  conflicts: "danger",
  "base-moved": "warning",
  upkeep: "warning",
  approved: "success",
  ready: "success",
  draft: "neutral",
  unread: "info",
  approvable: "success",
  reviewable: "accent",
};

/**
 * A tone as a GitHub label colour, so Upkeep's signals draw as the same
 * pills as GitHub's labels beside them, the same size, in GitHub's colours.
 */
const toneColors = new Map([
  ["accent", "0969da"],
  ["info", "8250df"],
  ["success", "1a7f37"],
  ["warning", "bf8700"],
  ["danger", "cf222e"],
  ["neutral", "6e7781"],
]);

/** A signal's colour as a label, by its tone. */
export const signalColor = (kind: Domain.SignalKind) =>
  toneColors.get(tones[kind]) ?? "6e7781";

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
export const reviewWords = new Map([
  ["APPROVED", "Approved"],
  ["CHANGES_REQUESTED", "Changes requested"],
  ["REVIEW_REQUIRED", "Review required"],
]);

/** Whether a pull request's checks passed, failed or are still going. */
export const checksTone = (state: string) => {
  if (state === "SUCCESS") return "pass";

  return state === "FAILURE" || state === "ERROR" ? "fail" : "pending";
};

/** The icon beside a pull request's checks, by how they went. */
export const checksIcons = {
  pass: octCheck,
  fail: octX,
  pending: octDotFill,
} as const;
