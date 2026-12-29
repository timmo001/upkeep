/**
 * The Pull requests sheet's routes, which are plain HTTP beside the RPC group
 * (as `/api/repositories` is), so nothing in the protocol changes. Every route
 * takes a dashboard or CLI token and acts as the user on GitHub (their own
 * token, or the server machine's `gh` login).
 *
 * - `GET pullRequestsPath` answers the `PullRequestList`: every open pull request and
 *   issue that involves the user, with the section each falls in (`order` sorts
 *   a section), and the notifications that stand alone. `POST refreshPath`
 *   collects again (at most every `refreshEveryMs`) and answers the same.
 * - `GET detailPath?url=` answers a `PullRequestDetailState` for any pull
 *   request or issue the user can read, on the sheet or not. It's cached while
 *   a kept one's head commit, activity and checks stay as they are, and for a
 *   minute for any other; `fresh=1` reads it again.
 * - `POST hidePath`, `reviewPath`, `mergePath`, `commentPath` and
 *   `markReadPath` answer an `ActionResult`; after each the item is read again
 *   and its change is on the feed.
 * - `GET settingsPath` and `PUT settingsPath` read and replace the
 *   `PullRequestSettings`.
 * - `GET changesPath` is a server-sent event stream: each event is named
 *   `change` and carries one `PullRequestChange` as JSON, with a comment line
 *   every 25 seconds to keep it open.
 *
 * A refused request answers `{ error }`: 400 for a body that doesn't read, 401
 * for no token or another scope, 404 for an action on an item that isn't kept
 * or a page that isn't there to read, 409 for an
 * action GitHub won't take, 502 for GitHub being unreachable. Times are epoch
 * milliseconds.
 */
import { Schema } from "effect";
import { RepoSlug } from "./ids.ts";
import type { WorkTimeStatus } from "./runs/Schema.ts";

export const pullRequestsPath = "/api/pull-requests";
export const refreshPath = `${pullRequestsPath}/refresh`;
export const detailPath = `${pullRequestsPath}/detail`;
export const hidePath = `${pullRequestsPath}/hide`;
export const reviewPath = `${pullRequestsPath}/review`;
export const mergePath = `${pullRequestsPath}/merge`;
export const commentPath = `${pullRequestsPath}/comment`;
export const markReadPath = `${pullRequestsPath}/mark-read`;
export const settingsPath = `${pullRequestsPath}/settings`;
export const changesPath = `${pullRequestsPath}/changes`;
export const openPath = `${pullRequestsPath}/open`;

/** What the sheet is called wherever it's named to a person; its address stays `?sheet=pull-requests`. */
export const sheetName = "Issues and PRs";

/** How long after a collection one asked for by hand is allowed, unless forced. */
export const refreshEveryMs = 60_000;

/** Most of a pull request's diff its detail carries; files past it say they're left out. */
export const detailDiffBytes = 2 * 1024 * 1024;

/** Something GitHub says about an item, which decides its section. */
export const SignalKind = Schema.Literals([
  "review-requested",
  "changes-requested",
  "unresolved",
  "new-comment",
  "mentioned",
  "failing-checks",
  "conflicts",
  "upkeep",
  "approved",
  "ready",
  "draft",
  "unread",
  "approvable",
  "reviewable",
]);

export type SignalKind = typeof SignalKind.Type;

/** A signal as a person reads it. */
export const signalLabel: Readonly<Record<SignalKind, string>> = {
  "review-requested": "review requested",
  "changes-requested": "changes requested",
  unresolved: "unresolved threads",
  "new-comment": "new comment",
  mentioned: "mentioned",
  "failing-checks": "failing checks",
  conflicts: "conflicts",
  upkeep: "Upkeep needs you",
  approved: "approved",
  ready: "ready to merge",
  draft: "draft",
  unread: "unread",
  approvable: "ready to approve",
  reviewable: "needs review",
};

export const Signal = Schema.Struct({
  kind: SignalKind,
  /** More about it, such as how many threads are open. */
  detail: Schema.NullOr(Schema.String),
});

export interface Signal extends Schema.Schema.Type<typeof Signal> {}

/** Where an item sits, from its signals and age, in the order the sheet shows them. */
export const sections = [
  "needs-you",
  "approve",
  "decide",
  "review",
  "blocked",
  "stale",
  "waiting",
  "backlog",
  "watching",
  "shepherd",
] as const;

export const Section = Schema.Literals(sections);

export type Section = typeof Section.Type;

/** The sections that start folded away. */
export const foldedSections: ReadonlySet<Section> = new Set([
  "backlog",
  "watching",
  "shepherd",
]);

export const sectionLabel: Readonly<Record<Section, string>> = {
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
};

export const ItemKind = Schema.Literals(["pull", "issue", "notification"]);

export type ItemKind = typeof ItemKind.Type;

/** The item's GitHub notification. */
export const Notification = Schema.Struct({
  id: Schema.String,
  /** Why GitHub sent it, such as `mention` or `review_requested`. */
  reason: Schema.String,
  unread: Schema.Boolean,
  updatedAt: Schema.Finite,
});

export interface Notification extends Schema.Schema.Type<typeof Notification> {}

/** What GitHub's own lists show of a pull request or issue. */
export const Facts = Schema.Struct({
  createdAt: Schema.Finite,
  avatar: Schema.NullOr(Schema.String),
  comments: Schema.Int,
  /** Each label's colour as GitHub keeps it, six hex digits, by name. */
  labelColors: Schema.Record(Schema.String, Schema.String),
  /** GitHub's review decision, such as `APPROVED` or `REVIEW_REQUIRED`. */
  review: Schema.NullOr(Schema.String),
  /** The head commit of a pull request, which its detail is kept by. */
  headSha: Schema.NullOr(Schema.String),
  /** The head commit's checks: those that passed, of how many, and overall. */
  checks: Schema.NullOr(
    Schema.Struct({
      state: Schema.String,
      passed: Schema.Int,
      total: Schema.Int,
    }),
  ),
});

export interface Facts extends Schema.Schema.Type<typeof Facts> {}

/** Where Shepherd has a pull request it looks after; absent while it's stopped. */
export const ShepherdState = Schema.Literals([
  "pending",
  "watching",
  "fixing",
  "off-hours",
]);

export type ShepherdState = typeof ShepherdState.Type;

/** An issue a pull request closes, or a pull request that closes an issue. */
export const LinkedItem = Schema.Struct({
  /** Its page on GitHub. */
  url: Schema.NonEmptyString,
  repo: RepoSlug,
  number: Schema.Int,
  title: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
});

export type LinkedItem = typeof LinkedItem.Type;

/** What a collection finds of an item, before the sheet places it. */
const foundFields = {
  /** Its page on GitHub, which it's known by. */
  url: Schema.NonEmptyString,
  kind: ItemKind,
  repo: RepoSlug,
  number: Schema.NullOr(Schema.Int),
  title: Schema.String,
  author: Schema.NullOr(Schema.String),
  /** Opened by the user. */
  yours: Schema.Boolean,
  /** Work rather than personal. */
  work: Schema.Boolean,
  /** Personal work that touches work: shown under Personal, folded away under Work. */
  crossover: Schema.Boolean,
  /** Its place in the review queue, by the priority labels; `null` with none. */
  priority: Schema.NullOr(Schema.Int),
  /** What GitHub's lists show of it; `null` for a notification. */
  github: Schema.NullOr(Facts),
  /** The user acted on it last. */
  youActedLast: Schema.Boolean,
  /** Someone other than its author, and not a bot, has taken part. */
  involved: Schema.Boolean,
  /** The latest activity by anyone but a bot. */
  activityAt: Schema.Finite,
  updatedAt: Schema.Finite,
  signals: Schema.Array(Signal),
  labels: Schema.Array(Schema.String),
  /** Left out when there are none, as on rows read before links were. */
  links: Schema.optionalKey(Schema.Array(LinkedItem)),
  notification: Schema.NullOr(Notification),
  /** What can change it, so an unchanged item is left alone. */
  fingerprint: Schema.String,
};

export const PullRequestFound = Schema.Struct(foundFields);

export type PullRequestFound = typeof PullRequestFound.Type;

export const PullRequestItem = Schema.Struct({
  ...foundFields,
  section: Section,
  firstSeen: Schema.Finite,
  /** When its fingerprint last moved. */
  changedAt: Schema.Finite,
  /** Out of its section until anything about it changes. */
  hidden: Schema.Boolean,
  /** Out of its section for good, through changes and after it leaves and comes back. */
  hiddenForever: Schema.Boolean,
  shepherd: Schema.NullOr(ShepherdState),
});

export type PullRequestItem = typeof PullRequestItem.Type;

const statusRanks = [
  "needs decision",
  "in progress",
  "ready",
  "planned",
  "needs research",
  null,
  "blocked",
  "on hold",
  "future",
] as const;

/** The shared status labels, as they match without case, from the most pressing to the most put off. */
export const statusOf = (labels: ReadonlyArray<string>) =>
  statusRanks.find(
    (status) =>
      status !== null && labels.some((label) => label.toLowerCase() === status),
  ) ?? null;

type Sortable = Pick<
  PullRequestItem,
  "activityAt" | "labels" | "priority" | "signals" | "yours" | "url"
>;

const approvedRank = (item: Sortable) =>
  item.signals.some(
    (signal) => signal.kind === "approvable" && signal.detail === "approved",
  )
    ? 0
    : 1;

/**
 * How a section sorts: the longest-quiet first for Going stale; the review
 * queue (Ready to approve, Needs a decision, Needs your review) by priority
 * label, then a maintainer's approval ahead of Copilot's, then the newest
 * activity; the backlog by status, then the newest activity; the rest by the
 * newest non-bot activity first. Ties go by URL.
 */
export const order = (
  section: Section,
): ((a: Sortable, b: Sortable) => number) => {
  const byUrl = (a: Sortable, b: Sortable) =>
    a.url < b.url ? -1 : a.url > b.url ? 1 : 0;

  const newest = (a: Sortable, b: Sortable) => b.activityAt - a.activityAt;

  if (section === "stale")
    return (a, b) => a.activityAt - b.activityAt || byUrl(a, b);

  if (section === "approve" || section === "decide" || section === "review")
    return (a, b) =>
      (a.priority ?? Number.MAX_SAFE_INTEGER) -
        (b.priority ?? Number.MAX_SAFE_INTEGER) ||
      approvedRank(a) - approvedRank(b) ||
      newest(a, b) ||
      byUrl(a, b);

  if (section === "backlog") {
    const rank = (item: Sortable) =>
      statusRanks.indexOf(item.yours ? statusOf(item.labels) : null);

    return (a, b) => rank(a) - rank(b) || newest(a, b) || byUrl(a, b);
  }

  return (a, b) => newest(a, b) || byUrl(a, b);
};

/** An open pull request or issue in the user's own account, involving them or not. */
export const OpenItem = Schema.Struct({
  url: Schema.NonEmptyString,
  kind: Schema.Literals(["pull", "issue"]),
  repo: RepoSlug,
  number: Schema.Int,
  title: Schema.String,
  author: Schema.NullOr(Schema.String),
  draft: Schema.Boolean,
  labels: Schema.Array(Schema.String),
  updatedAt: Schema.Finite,
});

export interface OpenItem extends Schema.Schema.Type<typeof OpenItem> {}

/** Everything open in the account, less what's hidden or left out of the sheet. */
export const OpenList = Schema.Struct({ items: Schema.Array(OpenItem) });

export interface OpenList extends Schema.Schema.Type<typeof OpenList> {}

/** Which areas a view shows: work's, personal or both. */
export const Scope = Schema.Literals(["work", "personal", "all"]);

export type Scope = typeof Scope.Type;

/**
 * The scope Decisions and the sheet open on. All, unless the split follows work
 * time (`Settings.quietFollowsWorkTime`): then work's in work time, and
 * personal outside it or while the user is away.
 */
export const defaultScope = (
  follows: boolean,
  time: Pick<WorkTimeStatus, "workTime" | "away">,
): Scope =>
  follows ? (time.workTime && !time.away ? "work" : "personal") : "all";

export const PullRequestList = Schema.Struct({
  /** Sorted by section, and within each by its `order`. */
  items: Schema.Array(PullRequestItem),
  /** When the last collection finished, `null` before the first. */
  refreshedAt: Schema.NullOr(Schema.Finite),
  /** When a collection asked for by hand is next allowed. */
  refreshAt: Schema.NullOr(Schema.Finite),
  /** A collection is running now. */
  collecting: Schema.Boolean,
  /** The scope the sheet opens on (`defaultScope`). */
  opensOn: Scope,
  /** Days without activity before an item is going stale. */
  staleDays: Schema.Int,
  /** The login the token belongs to; `null` with no token. */
  login: Schema.NullOr(Schema.String),
  /** Whether the server has a GitHub token for the user at all. */
  available: Schema.Boolean,
  /** Why the last collection failed, while it did. */
  error: Schema.NullOr(Schema.String),
});

export interface PullRequestList extends Schema.Schema.Type<
  typeof PullRequestList
> {}

/** One change to the list, for the feed. */
export const PullRequestChange = Schema.TaggedUnion({
  /** An item added, or changed in anything the sheet shows, section included. */
  Upsert: { item: PullRequestItem },
  /** An item gone: closed, merged, or no longer involving the user. */
  Remove: { url: Schema.NonEmptyString },
  /** A collection started. */
  Collecting: {},
  /** A collection finished, with why it failed when it did. */
  Collected: { at: Schema.Finite, error: Schema.NullOr(Schema.String) },
});

export type PullRequestChange = typeof PullRequestChange.Type;

/** What the sheet is told apart from the data: the rules the sections and scopes follow. */
export const PullRequestSettings = Schema.Struct({
  /** Days without activity before an item is going stale. */
  staleDays: Schema.Int,
  /** Labels that put a pull request ahead in the review queue, first first. */
  priorityLabels: Schema.Array(Schema.String),
  /** Items carrying one of these labels are left out. */
  ignoreLabels: Schema.Array(Schema.String),
  /**
   * Sites that are work, as `host/path` (a path and anything under it) or
   * `*.host`, matched against an item's page and its repository's. With none,
   * nothing is work.
   */
  work: Schema.Array(Schema.String),
  /** Sites left out altogether, in the same form. */
  exclude: Schema.Array(Schema.String),
  crossover: Schema.Struct({
    /** Personal work that touches work, by site. */
    sites: Schema.Array(Schema.String),
    /**
     * Repositories whose CODEOWNERS names the user on integrations, such as
     * `home-assistant/core`: an item labelled `integration: <name>` for one of
     * those is crossover, and their open items are followed.
     */
    codeowners: Schema.Array(RepoSlug),
  }),
  /** More GitHub searches to follow, with `{since}` for the stale window's start date. */
  searches: Schema.Array(Schema.String),
  /** Searches that only bring in what's clear to review. */
  reviewSearches: Schema.Array(Schema.String),
});

export type PullRequestSettings = typeof PullRequestSettings.Type;

export const defaultPullRequestSettings: PullRequestSettings = {
  staleDays: 14,
  priorityLabels: [],
  ignoreLabels: [],
  work: [],
  exclude: [],
  crossover: { sites: [], codeowners: [] },
  searches: [],
  reviewSearches: [],
};

export const DetailComment = Schema.Struct({
  author: Schema.NullOr(Schema.String),
  avatar: Schema.NullOr(Schema.String),
  /** Written by a bot, such as a CI report, which the sheet folds away. */
  bot: Schema.Boolean,
  /** Markdown, without hidden markup. */
  body: Schema.String,
  at: Schema.Finite,
});

export interface DetailComment extends Schema.Schema.Type<
  typeof DetailComment
> {}

export const MergeMethod = Schema.Literals(["squash", "merge", "rebase"]);

export type MergeMethod = typeof MergeMethod.Type;

/** One file's semantic diff, as `@plannotator/sem-jiff` gives it for the diff viewer. */
export const SemanticFile = Schema.Struct({
  path: Schema.String,
  oldPath: Schema.String,
  oldText: Schema.String,
  newText: Schema.String,
  patch: Schema.String,
  operations: Schema.Array(Schema.Unknown),
  folds: Schema.Array(Schema.Unknown),
  /** How many operations change what the code does, and how many can be skimmed. */
  read: Schema.Int,
  skim: Schema.Int,
});

export interface SemanticFile extends Schema.Schema.Type<typeof SemanticFile> {}

/** What a page's header shows, which is all there is to draw one the sheet doesn't keep. */
export const DetailHeader = Schema.Struct({
  /** GitHub's own address, `/pull/N` for a pull request however it was asked for. */
  url: Schema.NonEmptyString,
  kind: Schema.Literals(["pull", "issue"]),
  repo: RepoSlug,
  number: Schema.Int,
  title: Schema.String,
  author: Schema.NullOr(Schema.String),
  avatar: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
});

export interface DetailHeader extends Schema.Schema.Type<typeof DetailHeader> {}

/** Everything an item's detail shows, read from GitHub for one state of the item. */
export const PullRequestDetail = Schema.Struct({
  url: Schema.NonEmptyString,
  header: DetailHeader,
  /** The item's fingerprint when it was read; empty for one the sheet doesn't keep. */
  fingerprint: Schema.String,
  /** When it was read. */
  at: Schema.Finite,
  /** `OPEN`, or how it ended. */
  state: Schema.String,
  body: Schema.String,
  /** For a pull request: its branch and the one it merges into. */
  head: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  /** The head commit, which the cache is keyed by. */
  headSha: Schema.NullOr(Schema.String),
  draft: Schema.Boolean,
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN`. */
  mergeable: Schema.NullOr(Schema.String),
  /** GitHub's `CLEAN`, `BLOCKED`, `UNSTABLE` and the rest: whether it can merge now. */
  mergeState: Schema.NullOr(Schema.String),
  /** The ways its repository lets a pull request merge, in the order to offer them. */
  mergeMethods: Schema.Array(MergeMethod),
  /** How its author stands with the repository, such as `MEMBER` or `CONTRIBUTOR`. */
  authorAssociation: Schema.NullOr(Schema.String),
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
  changedFiles: Schema.NullOr(Schema.Int),
  /** Who a review is asked of, people and teams. */
  reviewers: Schema.Array(Schema.String),
  /** Each reviewer's latest review, with what they said. */
  reviews: Schema.Array(
    Schema.Struct({
      ...DetailComment.fields,
      /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED` or `DISMISSED`. */
      state: Schema.String,
    }),
  ),
  comments: Schema.Array(DetailComment),
  /** The review threads still open, with the code they're on. */
  threads: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      line: Schema.NullOr(Schema.Int),
      outdated: Schema.Boolean,
      /** The lines of the diff the thread sits on. */
      hunk: Schema.NullOr(Schema.String),
      comments: Schema.Array(DetailComment),
    }),
  ),
  /** The head commit's checks, with the last 40 lines of up to three failed runs' logs. */
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.Literals(["passed", "failed", "pending", "skipped"]),
      url: Schema.NullOr(Schema.String),
      log: Schema.NullOr(Schema.String),
    }),
  ),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      additions: Schema.Int,
      deletions: Schema.Int,
    }),
  ),
  /** A pull request's unified diff, up to `detailDiffBytes`; null when GitHub won't give it. */
  diff: Schema.NullOr(Schema.String),
  /** The semantic diff of each changed file sem-jiff reads; files it doesn't keep the plain diff. */
  semantic: Schema.Array(SemanticFile),
  /** The issues a pull request closes. */
  closes: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      state: Schema.String,
    }),
  ),
});

export interface PullRequestDetail extends Schema.Schema.Type<
  typeof PullRequestDetail
> {}

export const PullRequestDetailState = Schema.Struct({
  detail: PullRequestDetail,
  /** It came from the cache, with nothing read from GitHub. */
  cached: Schema.Boolean,
});

export interface PullRequestDetailState extends Schema.Schema.Type<
  typeof PullRequestDetailState
> {}

export const HideRequest = Schema.Struct({
  url: Schema.NonEmptyString,
  /** `shown` brings it back, `until-changed` hides it till its fingerprint moves, `forever` for good. */
  hide: Schema.Literals(["shown", "until-changed", "forever"]),
});

export interface HideRequest extends Schema.Schema.Type<typeof HideRequest> {}

export const ReviewRequest = Schema.Struct({
  url: Schema.NonEmptyString,
  event: Schema.Literals(["approve", "request-changes", "comment"]),
  /** Required to request changes or comment. */
  body: Schema.NullOr(Schema.String),
  /** With an approval: merge it the way given if GitHub lets it now, and never turn on auto-merge. */
  merge: Schema.optionalKey(MergeMethod),
});

export interface ReviewRequest extends Schema.Schema.Type<
  typeof ReviewRequest
> {}

export const MergeRequest = Schema.Struct({
  url: Schema.NonEmptyString,
  method: MergeMethod,
});

export interface MergeRequest extends Schema.Schema.Type<typeof MergeRequest> {}

export const CommentRequest = Schema.Struct({
  url: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
});

export interface CommentRequest extends Schema.Schema.Type<
  typeof CommentRequest
> {}

export const MarkReadRequest = Schema.Struct({ url: Schema.NonEmptyString });

export interface MarkReadRequest extends Schema.Schema.Type<
  typeof MarkReadRequest
> {}

/** How a merge ended: now, into the merge queue, still going, or set to merge once it's ready. */
export const MergeOutcome = Schema.Literals([
  "merged",
  "enqueued",
  "pending",
  "auto-merge",
]);

export type MergeOutcome = typeof MergeOutcome.Type;

export const ActionResult = Schema.Struct({
  /** What was done, in a line the sheet can show. */
  message: Schema.String,
  /** For a merge, or an approval that asked for one, how it ended. */
  merged: Schema.optionalKey(MergeOutcome),
  /** An approval that asked to merge that GitHub wouldn't merge yet: why. */
  notMerged: Schema.optionalKey(Schema.String),
  /** The item as it stands now; `null` when it has left the list. */
  item: Schema.NullOr(PullRequestItem),
});

export interface ActionResult extends Schema.Schema.Type<typeof ActionResult> {}

/** Every refusal's body. */
export const Refused = Schema.Struct({ error: Schema.String });
