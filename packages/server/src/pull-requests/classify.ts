/**
 * How the Pull requests sheet reads and places an item, as pure functions:
 * what GitHub says of a pull request or issue becomes the signals that decide
 * its section (`read`), and the signals and age decide the section
 * (`sectionOf`). Sections come from GitHub's signals alone, with no model:
 * what needs the user, what's blocked, what's gone quiet, what waits on
 * others, and the rest. The rules are the Attention page's before the switch,
 * kept as they were, so a pull request lands where it always did.
 */
import { RepoSlug } from "@upkeep/api/ids";
import {
  type Facts,
  type LinkedItem,
  type PullRequestFound,
  type Section,
  type Signal,
  type SignalKind,
  statusOf,
} from "@upkeep/api/pull-requests";
import type { Author, Node, Pull, Thread } from "./graphql.ts";

const day = 86_400_000;

/** Signals that ask something of the user. */
const needsYou: ReadonlySet<SignalKind> = new Set([
  "review-requested",
  "changes-requested",
  "unresolved",
  "new-comment",
  "mentioned",
]);

/**
 * Signals that stop the user's own work going in. A moved base isn't one: with
 * no conflict there's nothing to fix, and conflicts block on their own.
 */
const blocking: ReadonlySet<SignalKind> = new Set([
  "failing-checks",
  "conflicts",
  "upkeep",
]);

export interface Placed {
  readonly kind: PullRequestFound["kind"];
  readonly signals: PullRequestFound["signals"];
  readonly labels: PullRequestFound["labels"];
  readonly yours: boolean;
  readonly activityAt: number;
  readonly involved: boolean;
  /** Shepherd looks after it, and brings what needs the user to the Inbox. */
  readonly shepherd?: boolean;
  /** The review write-up says a maintainer's call comes before a review. */
  readonly decided?: boolean;
  /** A note says it's waiting on something for now, so it isn't going stale. */
  readonly noted?: boolean;
}

/**
 * An item's section. What needs the user comes first, then what's blocked.
 * Their drafts, and their issues nobody else has taken part in, are their
 * backlog; the rest of their own have gone quiet or wait on someone else.
 * Everything else is only watched. On their own, the shared status labels say
 * more: a decision waits on them, In Progress isn't backlog, and Blocked, On
 * Hold or Future is. Their own pull request that's ready to merge, which takes
 * an approval or nobody else asked to review, and their right to merge it,
 * needs them to merge it rather than waiting. Someone else's that they can
 * merge is in the review queue when it's clear to review: ready to approve,
 * needing a decision when its write-up says so, or needing their review.
 */
export const sectionOf = (
  item: Placed,
  now: number,
  staleDays: number,
): Section => {
  const kinds = new Set(item.signals.map((signal) => signal.kind));

  // What comes in on it is Shepherd's to fix or ask about. Someone else's
  // that was pushed to still waits on a review or approval, which Shepherd
  // doesn't give
  if (
    item.shepherd === true &&
    (item.yours || !(kinds.has("approvable") || kinds.has("reviewable")))
  )
    return "shepherd";

  const quiet = now - item.activityAt >= staleDays * day;
  const status = item.yours ? statusOf(item.labels) : null;

  // A reply left longer than the stale window has gone quiet instead
  if (quiet) kinds.delete("new-comment");

  if (
    [...kinds].some((kind) => needsYou.has(kind)) ||
    status === "needs decision"
  )
    return "needs-you";

  if (item.yours && [...kinds].some((kind) => blocking.has(kind)))
    return "blocked";

  if (!item.yours) {
    if (kinds.has("approvable")) return "approve";

    if (kinds.has("reviewable"))
      return item.decided === true ? "decide" : "review";

    return "watching";
  }

  if (
    status === "blocked" ||
    status === "on hold" ||
    status === "future" ||
    (status !== "in progress" &&
      (kinds.has("draft") || (item.kind === "issue" && !item.involved)))
  )
    return "backlog";

  // Their own pull request that's ready to merge waits on them. An approval
  // alone doesn't: a maintainer may still have to merge it
  if (item.kind === "pull" && kinds.has("ready")) return "needs-you";

  return quiet && item.noted !== true ? "stale" : "waiting";
};

/** How long a reply to a notification can come before its last update and still answer it, since GitHub may move the thread's time to the reply's. */
const replyLag = 60_000;

/** Whether an author is a bot, such as Renovate or a CI app. */
export const isBot = (author: Author) =>
  author === null ||
  author.__typename === "Bot" ||
  /\[bot\]$/i.test(author.login);

export const time = (value: string | null | undefined) =>
  Date.parse(value ?? "") || 0;

const same = (a: string | undefined, b: string) =>
  a !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * More reviewers asked at once than this is a request to every code owner,
 * such as a pull request opened against the wrong branch, not one to the user.
 */
const massRequest = 10;

/**
 * Whether a pull request's review is asked of the user now: `you` when it is,
 * `mass` when it's one of more than `massRequest` asked at once, or null.
 * `searched` is a search's word that it's asked of the user or a team of
 * theirs, for when the teams they're in couldn't be read.
 */
export const requestFor = (
  requests: Pull["reviewRequests"],
  login: string,
  teams: ReadonlySet<string>,
  searched = false,
): "you" | "mass" | null => {
  const asked =
    searched ||
    requests.nodes.some(
      (request) =>
        same(request?.requestedReviewer?.login, login) ||
        teams.has(
          request?.requestedReviewer?.combinedSlug?.toLowerCase() ?? "",
        ),
    );

  if (!asked) return null;

  return requests.totalCount > massRequest ? "mass" : "you";
};

/**
 * Whether Copilot's latest review recommends approving the pull request as it
 * is now: on its current head commit, with no open issues. Copilot reviews
 * once unless it's set to review every push, so a verdict on an older commit
 * doesn't count. Its overview is text, opening with a marker and a heading
 * such as `### 🟢 Approval recommended`.
 */
export const copilotApproves = (
  node: Pick<Pull, "copilotReview" | "headRefOid">,
) => {
  const review = node.copilotReview.nodes.at(-1);

  if (
    review === null ||
    review === undefined ||
    review.commit?.oid !== node.headRefOid ||
    !review.body.includes("<!-- ccr-overview-v2 -->")
  )
    return false;

  const verdict = /^###\s+\S+\s+(.+?)\s*$/m.exec(review.body)?.[1];
  const issues = /\b(No|\d+) open issues?\b/.exec(review.body)?.[1];

  return (
    verdict === "Approval recommended" &&
    (issues === undefined || issues === "No")
  );
};

/** Authors who can merge their own work, or were trusted with the repository. */
const maintainers = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The place in `priorityLabels` of the first label an item carries, or null with none, matched without regard to case. */
export const priorityOf = (
  labels: ReadonlyArray<string>,
  priorityLabels: ReadonlyArray<string>,
) => {
  const index = priorityLabels.findIndex((wanted) =>
    labels.some((label) => same(label, wanted)),
  );

  return index === -1 ? null : index;
};

/** Check runs and statuses that count as passed, as GitHub tallies them. */
const passed = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

const passedOf = (
  counts: ReadonlyArray<{ readonly state: string; readonly count: number }>,
) =>
  counts
    .filter((each) => passed.has(each.state))
    .reduce((total, each) => total + each.count, 0);

const rollupOf = (node: Node) =>
  node.__typename === "PullRequest"
    ? (node.commits.nodes.at(-1)?.commit.statusCheckRollup ?? null)
    : null;

/** What GitHub's own lists show of a pull request or issue. */
export const factsOf = (node: Node): Facts => {
  const rollup = rollupOf(node);

  return {
    createdAt: time(node.createdAt),
    avatar: node.author?.avatarUrl ?? null,
    comments: node.comments.totalCount,
    labelColors: Object.fromEntries(
      (node.labels?.nodes ?? []).flatMap((label) =>
        label?.color === undefined ? [] : [[label.name, label.color]],
      ),
    ),
    review: node.__typename === "PullRequest" ? node.reviewDecision : null,
    headSha: node.__typename === "PullRequest" ? node.headRefOid : null,
    checks:
      rollup === null
        ? null
        : {
            state: rollup.state,
            passed:
              passedOf(rollup.contexts.checkRunCountsByState ?? []) +
              passedOf(rollup.contexts.statusContextCountsByState ?? []),
            total: rollup.contexts.totalCount,
          },
  };
};

/** The issues a pull request closes, or the pull requests that close an issue. */
const linksOf = (node: Node): ReadonlyArray<LinkedItem> =>
  (node.__typename === "PullRequest"
    ? node.closingIssuesReferences
    : node.closedByPullRequestsReferences
  )?.nodes.flatMap((each) =>
    each === null
      ? []
      : [
          {
            url: each.url,
            repo: RepoSlug.make(each.repository.nameWithOwner),
            number: each.number,
            title: each.title,
            state: each.state,
          },
        ],
  ) ?? [];

/** Everything that decides an item's section or what the sheet shows of it, so a move is kept. */
export const fingerprintOf = (
  item: Pick<
    PullRequestFound,
    | "updatedAt"
    | "title"
    | "involved"
    | "youActedLast"
    | "signals"
    | "notification"
    | "github"
    | "work"
    | "crossover"
  >,
) =>
  JSON.stringify([
    item.updatedAt,
    item.title,
    item.involved,
    item.youActedLast,
    item.signals,
    item.notification?.updatedAt ?? null,
    item.notification?.unread ?? null,
    item.github?.checks ?? null,
    item.github?.review ?? null,
    item.github?.headSha ?? null,
    item.work,
    item.crossover,
  ]);

/** What decides whether the user's own pull request is ready to merge. */
export interface ReadyInput {
  readonly draft: boolean;
  /** The user may merge in its repository: admin, maintain or write. */
  readonly canMerge: boolean;
  readonly mergeable: string;
  /** The head commit's check rollup state, undefined with no checks. */
  readonly checks: string | undefined;
  readonly decision: string | null;
  /** A review is still asked of someone. */
  readonly reviewWaiting: boolean;
}

/**
 * Whether their own pull request waits only on them to merge it. In the
 * user's own repositories nobody else reviews, so a green pull request with
 * no review asked of anyone is ready. Elsewhere a required review still to
 * come, or no right to merge, leaves it waiting on a maintainer instead.
 */
export const isReady = (input: ReadyInput) =>
  !input.draft &&
  input.canMerge &&
  input.mergeable !== "CONFLICTING" &&
  (input.checks === undefined || input.checks === "SUCCESS") &&
  input.decision !== "CHANGES_REQUESTED" &&
  input.decision !== "REVIEW_REQUIRED" &&
  (input.decision === "APPROVED" || !input.reviewWaiting);

/** What's known of an item before its notification is read. */
export interface Read {
  readonly item: PullRequestFound;
  /**
   * When the user commented or reviewed, while that's the latest from anyone
   * but a bot; null when someone else spoke after them, or they haven't.
   */
  readonly answeredAt: number | null;
}

/**
 * A pull request or issue's signals and who acted last, from the user's
 * point of view. Most signals only come up on their own items; a review
 * request comes up on anyone's, unless it's withdrawn or one of a mass
 * request. `teams` are the user's, by `org/slug` in lower case. Someone
 * else's pull request they can merge joins the review queue once it's clear
 * to review, ordered by `priorityLabels`.
 */
export const read = (
  node: Node,
  you: string,
  reviewRequested: boolean,
  teams: ReadonlySet<string>,
  priorityLabels: ReadonlyArray<string> = [],
): Read => {
  const yours = same(node.author?.login, you);
  const signals: Array<Signal> = [];

  const labels = (node.labels?.nodes ?? []).flatMap((label) =>
    label === null ? [] : [label.name],
  );

  const signal = (kind: SignalKind, detail: string | null = null) =>
    signals.push({ kind, detail });

  const comment = node.comments.nodes.at(-1) ?? null;

  const events = [
    ...(comment === null || isBot(comment.author)
      ? []
      : [
          {
            who: comment.author?.login,
            at: time(comment.createdAt),
            comment: true,
          },
        ]),
    ...(node.__typename === "PullRequest"
      ? node.latestReviews.nodes.flatMap((review) =>
          review === null || isBot(review.author)
            ? []
            : [
                {
                  who: review.author?.login,
                  at: time(review.submittedAt),
                  comment: false,
                },
              ],
        )
      : []),
  ].toSorted((a, b) => b.at - a.at);

  const last = events[0];

  const lastCommit =
    node.__typename === "PullRequest"
      ? (node.commits.nodes.at(-1)?.commit ?? null)
      : null;

  const activityAt = Math.max(
    time(node.createdAt),
    last?.at ?? 0,
    yours ? time(lastCommit?.committedDate) : 0,
  );

  if (yours && last !== undefined && last.comment && !same(last.who, you))
    signal("new-comment", last.who ?? null);

  if (node.__typename === "PullRequest") {
    const requested = requestFor(
      node.reviewRequests,
      you,
      teams,
      reviewRequested,
    );

    if (requested === "you" && !yours) signal("review-requested");

    if (node.isDraft) signal("draft");

    const checks = lastCommit?.statusCheckRollup?.state;

    const canMerge = ["ADMIN", "MAINTAIN", "WRITE"].includes(
      node.repository.viewerPermission ?? "",
    );

    // The user's approval of the code as it is now is their part done, so it
    // leaves the review queue until a new commit comes
    const youApproved = node.latestReviews.nodes.some(
      (review) =>
        review !== null &&
        review.state === "APPROVED" &&
        same(review.author?.login, you) &&
        review.commit?.oid === node.headRefOid,
    );

    // A pull request that follows another, such as docs for a code change,
    // waits until its parent merges, so the user doesn't review a change that
    // may still move
    const parentOpen =
      labels.some((label) => same(label, "has-parent")) &&
      !labels.some((label) => same(label, "parent-merged"));

    // Someone else's that the user can merge, with nothing in the way of a
    // review: checks passed, no conflicts, no changes asked for, and no
    // thread still open on the code as it is now. A bot's, such as a
    // dependency update, is left to its own automation, and one already
    // approved, by the user or anyone, waits only on a merge, not on them
    if (
      !yours &&
      !youApproved &&
      node.reviewDecision !== "APPROVED" &&
      !isBot(node.author) &&
      !node.isDraft &&
      !parentOpen &&
      canMerge
    ) {
      const openThreads = node.reviewThreads.nodes.some(
        (thread) => thread !== null && !thread.isResolved && !thread.isOutdated,
      );

      const clear =
        checks === "SUCCESS" &&
        node.mergeable !== "CONFLICTING" &&
        node.reviewDecision !== "CHANGES_REQUESTED" &&
        !openThreads;

      const maintainer = maintainers.has(node.authorAssociation);

      // Closing an issue means the work was asked for
      const agreed = node.closingIssuesReferences.nodes.some(
        (issue) => issue !== null,
      );

      if (clear && copilotApproves(node) && (maintainer || agreed)) {
        signal(
          "approvable",
          maintainer ? "Copilot, maintainer" : "Copilot, agreed work",
        );
      } else if (clear) {
        signal("reviewable", maintainer ? "maintainer" : null);
      }
    }

    if (yours) {
      if (node.reviewDecision === "CHANGES_REQUESTED")
        signal("changes-requested");

      if (node.reviewDecision === "APPROVED") signal("approved");

      const unresolved = node.reviewThreads.nodes.filter((thread) => {
        const author = thread?.comments.nodes.at(-1)?.author ?? null;

        return (
          thread !== null &&
          !thread.isResolved &&
          !isBot(author) &&
          !same(author?.login, you)
        );
      }).length;

      if (unresolved > 0) signal("unresolved", String(unresolved));

      if (checks === "FAILURE" || checks === "ERROR") signal("failing-checks");

      if (node.mergeable === "CONFLICTING") signal("conflicts");

      // In the user's own repositories nobody else reviews, so a green pull
      // request with no review asked of anyone waits only on them to merge it.
      // Elsewhere a required review still to come, or no right to merge,
      // leaves it waiting on a maintainer instead.
      const reviewWaiting = node.reviewRequests.nodes.some(
        (request) => request !== null,
      );

      if (
        isReady({
          draft: node.isDraft,
          canMerge,
          mergeable: node.mergeable,
          checks,
          decision: node.reviewDecision,
          reviewWaiting,
        })
      )
        signal("ready");
    }
  }

  const github = factsOf(node);
  const links = linksOf(node);

  const item: Omit<PullRequestFound, "fingerprint"> = {
    url: node.url,
    kind: node.__typename === "PullRequest" ? "pull" : "issue",
    repo: RepoSlug.make(node.repository.nameWithOwner),
    number: node.number,
    title: node.title,
    author: node.author?.login ?? null,
    yours,
    work: false,
    crossover: false,
    priority: priorityOf(labels, priorityLabels),
    github,
    youActedLast: last === undefined ? yours : same(last.who, you),
    involved: node.participants.nodes.some(
      (person) =>
        person !== null &&
        !same(person.login, node.author?.login ?? "") &&
        !/\[bot\]$/i.test(person.login),
    ),
    activityAt,
    updatedAt: time(node.updatedAt),
    signals,
    labels,
    ...(links.length > 0 && { links }),
    notification: null,
  };

  return {
    item: { ...item, fingerprint: fingerprintOf(item) },
    answeredAt: last !== undefined && same(last.who, you) ? last.at : null,
  };
};

/**
 * A notification's page: its pull request or issue, or for anything else,
 * such as a release, the repository's notifications with the thread's ID, so
 * each thread is still its own item.
 */
export const pageOf = (thread: Thread) => {
  const api = `https://api.github.com/repos/${thread.repository.full_name}/`;
  const url = thread.subject.url ?? "";
  const repo = `https://github.com/${thread.repository.full_name}`;

  if (url.startsWith(`${api}pulls/`))
    return `${repo}/pull/${url.slice(`${api}pulls/`.length)}`;

  if (url.startsWith(`${api}issues/`))
    return `${repo}/issues/${url.slice(`${api}issues/`.length)}`;

  return `https://github.com/notifications?query=repo%3A${thread.repository.full_name}#${thread.id}`;
};

/**
 * Signals a notification's reason gives. A review request counts only while
 * it's still asked of the user and not one of a mass request, when `request`
 * says so; undefined when that couldn't be read, which keeps it. Only a
 * mention of the user is one: a team's is everyone in it, such as a code
 * owners team pinged on every pull request in its area, so it stays a
 * notification only. `answeredAt` is when the user last spoke on its item,
 * while nobody has since: a reply from then on settles the mention and the
 * unread, as a notification stays unread when they answer from anywhere but
 * its page.
 */
export const notificationSignals = (
  thread: Pick<Thread, "unread" | "reason" | "updated_at">,
  request: ReturnType<typeof requestFor> | undefined,
  answeredAt: number | null = null,
): Array<Signal> => {
  const answered =
    answeredAt !== null && answeredAt >= time(thread.updated_at) - replyLag;

  return [
    ...(thread.unread && !answered
      ? [{ kind: "unread" as const, detail: null }]
      : []),
    ...(thread.reason === "mention" && !answered
      ? [{ kind: "mentioned" as const, detail: null }]
      : []),
    ...(thread.reason === "review_requested" &&
    (request === undefined || request === "you")
      ? [{ kind: "review-requested" as const, detail: null }]
      : []),
  ];
};

/**
 * Whether a URL is on one of these sites: `host/path` matches that path and
 * anything under it, `*.host` any subdomain of it.
 */
export const onSite = (url: string, sites: ReadonlyArray<string>) => {
  const bare = url.replace(/^https?:\/\//, "").toLowerCase();
  const host = bare.split("/")[0] ?? "";

  return sites.some((site) => {
    const pattern = site.toLowerCase();

    if (pattern.startsWith("*.")) {
      const domain = pattern.slice(2);

      return host === domain || host.endsWith(`.${domain}`);
    }

    return bare === pattern || bare.startsWith(`${pattern}/`);
  });
};

/**
 * The `integration: <name>` labels of the components a CODEOWNERS file names
 * the user on, such as `homeassistant/components/lyric/ @you`.
 */
export const ownedIn = (codeowners: string, login: string) => {
  const owner = `@${login.toLowerCase()}`;

  return [
    ...new Set(
      codeowners.split("\n").flatMap((line) => {
        const [path, ...owners] = line.trim().split(/\s+/);
        const name = /(?:^|\/)components\/([^/]+)\/?$/.exec(path ?? "")?.[1];

        return name !== undefined &&
          !line.trim().startsWith("#") &&
          owners.some((each) => each.toLowerCase() === owner)
          ? [`integration: ${name.toLowerCase()}`]
          : [];
      }),
    ),
  ];
};

/** Repositories as `repo:` qualifiers, in searches short enough for GitHub. */
export const repoSearches = (repos: ReadonlyArray<string>, prefix: string) => {
  const searches: Array<string> = [];
  let current = prefix;

  for (const repo of repos) {
    const next = `${current} repo:${repo}`;

    if (next.length > 250 && current !== prefix) {
      searches.push(current);
      current = `${prefix} repo:${repo}`;
    } else current = next;
  }

  if (current !== prefix) searches.push(current);

  return searches;
};

/** Labels as one search's `label:` qualifier, any of which matches, in searches short enough for GitHub. */
export const labelSearches = (
  labels: ReadonlyArray<string>,
  prefix: string,
) => {
  const searches: Array<string> = [];
  let current: Array<string> = [];

  const search = (names: ReadonlyArray<string>) =>
    `${prefix} label:${names.map((name) => JSON.stringify(name)).join(",")}`;

  for (const label of labels) {
    if (current.length > 0 && search([...current, label]).length > 250) {
      searches.push(search(current));
      current = [];
    }

    current.push(label);
  }

  if (current.length > 0) searches.push(search(current));

  return searches;
};
