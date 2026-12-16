/**
 * The attention job: read every open pull request and issue that involves
 * you, the ones waiting on your review, the open ones on tracked repositories
 * and the worker's own searches, plus unread notifications, and send them to
 * the server for the Attention page. Each item carries GitHub's signals, such
 * as changes requested, failing checks or conflicts, which decide its section
 * there. Notifications and base branch reads are conditional, so a quiet
 * period costs little. When a search fails, what the page holds that no
 * search found is read by its own page, so an item closed by hand still goes
 * and one still open shows where it stands now.
 */
import { Api, Graphql } from "@timmo001/effect-gh";
import { Catalogue, Domain } from "@upkeep/api";
import { homedir } from "node:os";
import { Clock, Effect, Option, Schema } from "effect";
import { reason } from "../Failure";
import * as Kept from "../Kept";
import * as Names from "../Names";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { run } from "./bump";

const day = 86_400_000;

/** How many results each search reads at most. */
const maxPerSearch = 300;

/**
 * How many results one page of a search reads. Each pull request carries
 * Copilot's overview and its threads, and GitHub gives up on 50 of a busy
 * repository's at once with a 502.
 */
const pageSize = 25;

/**
 * How long before a notification's last update your reply can come and still
 * answer it, since GitHub may move the thread's time to your own reply's.
 */
const replyLag = 60_000;

/** How many of your pull requests have their base branch checked each run. */
const maxBaseChecks = 30;

const Author = Schema.NullOr(
  Schema.Struct({
    __typename: Schema.String,
    login: Schema.String,
    avatarUrl: Schema.optionalKey(Schema.String),
  }),
);

const Event = Schema.Struct({ author: Author, createdAt: Schema.String });

/** Linked pull requests or issues, by their pages. */
const Urls = Schema.Struct({
  nodes: Schema.Array(Schema.NullOr(Schema.Struct({ url: Schema.String }))),
});

const Common = {
  url: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** `OPEN`, or how it ended: `CLOSED`, or `MERGED` for a pull request. */
  state: Schema.optionalKey(Schema.String),
  author: Author,
  repository: Schema.Struct({
    nameWithOwner: Schema.String,
    viewerPermission: Schema.NullOr(Schema.String),
  }),
  comments: Schema.Struct({
    totalCount: Schema.optionalKey(Schema.Int),
    nodes: Schema.Array(Schema.NullOr(Event)),
  }),
  participants: Schema.Struct({
    nodes: Schema.Array(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
  }),
  labels: Schema.NullOr(
    Schema.Struct({
      nodes: Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            name: Schema.String,
            color: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
};

/** How many of the head commit's checks ended in each state. */
const Counts = Schema.Array(
  Schema.Struct({ state: Schema.String, count: Schema.Int }),
);

/** Who a pull request's review is asked of now: people, or teams by `org/slug`. */
const ReviewRequests = Schema.Struct({
  totalCount: Schema.Int,
  nodes: Schema.Array(
    Schema.NullOr(
      Schema.Struct({
        requestedReviewer: Schema.NullOr(
          Schema.Struct({
            login: Schema.optionalKey(Schema.String),
            combinedSlug: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    ),
  ),
});

const reviewRequestFields = `
  totalCount
  nodes {
    requestedReviewer {
      ... on User { login }
      ... on Team { combinedSlug }
    }
  }
`;

const Pull = Schema.Struct({
  __typename: Schema.Literal("PullRequest"),
  ...Common,
  isDraft: Schema.Boolean,
  mergeable: Schema.String,
  reviewDecision: Schema.NullOr(Schema.String),
  /** The author's standing on the repository, such as `MEMBER` or `NONE`. */
  authorAssociation: Schema.String,
  headRefOid: Schema.String,
  /** Copilot's latest review: its overview, and the commit it reviewed. */
  copilotReview: Schema.Struct({
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          body: Schema.String,
          commit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
        }),
      ),
    ),
  }),
  baseRefName: Schema.String,
  headRefName: Schema.optionalKey(Schema.String),
  closingIssuesReferences: Schema.optionalKey(Urls),
  commits: Schema.Struct({
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          commit: Schema.Struct({
            committedDate: Schema.String,
            statusCheckRollup: Schema.NullOr(
              Schema.Struct({
                state: Schema.String,
                contexts: Schema.optionalKey(
                  Schema.Struct({
                    totalCount: Schema.Int,
                    checkRunCountsByState: Schema.NullOr(Counts),
                    statusContextCountsByState: Schema.NullOr(Counts),
                  }),
                ),
              }),
            ),
          }),
        }),
      ),
    ),
  }),
  reviewRequests: ReviewRequests,
  reviewThreads: Schema.Struct({
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          isResolved: Schema.Boolean,
          isOutdated: Schema.Boolean,
          comments: Schema.Struct({
            nodes: Schema.Array(
              Schema.NullOr(Schema.Struct({ author: Author })),
            ),
          }),
        }),
      ),
    ),
  }),
  latestReviews: Schema.Struct({
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          author: Author,
          state: Schema.String,
          submittedAt: Schema.NullOr(Schema.String),
          /** The commit it reviewed. */
          commit: Schema.optionalKey(
            Schema.NullOr(Schema.Struct({ oid: Schema.String })),
          ),
        }),
      ),
    ),
  }),
});

export type Pull = typeof Pull.Type;

const Issue = Schema.Struct({
  __typename: Schema.Literal("Issue"),
  ...Common,
  parent: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ url: Schema.String })),
  ),
  subIssues: Schema.optionalKey(Urls),
  blockedBy: Schema.optionalKey(Urls),
});

export type Issue = typeof Issue.Type;

const common = `
  url number title createdAt updatedAt
  author { __typename login avatarUrl(size: 40) }
  repository { nameWithOwner viewerPermission }
  comments(last: 1) { totalCount nodes { author { __typename login } createdAt } }
  participants(first: 10) { nodes { login } }
  labels(first: 20) { nodes { name color } }
`;

/** What's read of a pull request or issue, by a search or by its page. */
const fields = `
  __typename
  ... on PullRequest {
    ${common}
    state
    isDraft mergeable reviewDecision authorAssociation
    headRefOid baseRefName headRefName
    copilotReview: reviews(author: "copilot-pull-request-reviewer[bot]", last: 1) {
      nodes { body commit { oid } }
    }
    closingIssuesReferences(first: 10) { nodes { url } }
    commits(last: 1) {
      nodes {
        commit {
          committedDate
          statusCheckRollup {
            state
            contexts(first: 0) {
              totalCount
              checkRunCountsByState { state count }
              statusContextCountsByState { state count }
            }
          }
        }
      }
    }
    reviewRequests(first: 20) { ${reviewRequestFields} }
    reviewThreads(first: 50) {
      nodes {
        isResolved isOutdated
        comments(last: 1) { nodes { author { __typename login } } }
      }
    }
    latestReviews(first: 20) {
      nodes { author { __typename login } state submittedAt commit { oid } }
    }
  }
  ... on Issue {
    ${common}
    state
    parent { url }
    subIssues(first: 20) { nodes { url } }
    blockedBy(first: 10) { nodes { url } }
  }
`;

const document = `
  query ($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: ${pageSize}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }
`;

const Page = Schema.Struct({
  search: Schema.Struct({
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.StructWithRest(Schema.Struct({ __typename: Schema.String }), [
          Schema.Record(Schema.String, Schema.Unknown),
        ]),
      ),
    ),
  }),
});

const decodeItem = Schema.decodeUnknownEffect(Schema.Union([Pull, Issue]));

/** Every pull request and issue a search finds, up to `maxPerSearch`. */
const searchAll = Effect.fnUntraced(function* (q: string) {
  const found: Array<Pull | Issue> = [];
  let after: string | null = null;

  do {
    const page: typeof Page.Type = yield* Graphql.query(
      document,
      { q, after },
      Page,
    );

    // Anything else a search can find, such as a discussion, is left out
    for (const node of page.search.nodes) {
      if (node?.__typename === "PullRequest" || node?.__typename === "Issue") {
        found.push(yield* decodeItem(node));
      }
    }

    const { hasNextPage, endCursor } = page.search.pageInfo;

    after = hasNextPage && found.length < maxPerSearch ? endCursor : null;
  } while (after !== null);

  return found;
});

const Resources = Schema.Record(
  Schema.String,
  Schema.NullOr(
    Schema.StructWithRest(Schema.Struct({ __typename: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
);

/**
 * The pull requests and issues at these pages as they are now, read
 * `pageSize` at a time, by page; null for one that's closed, merged, gone or
 * out of reach. Fails when any batch can't be read, since what it held is
 * then unknown.
 */
export const currentOf = Effect.fnUntraced(function* (
  urls: ReadonlyArray<string>,
) {
  const current = new Map<string, Pull | Issue | null>();

  for (let start = 0; start < urls.length; start += pageSize) {
    const batch = urls.slice(start, start + pageSize);

    const result = yield* Graphql.query(
      `query (${batch.map((_, index) => `$u${index}: URI!`).join(", ")}) {
        ${batch.map((_, index) => `r${index}: resource(url: $u${index}) { ${fields} }`).join("\n")}
      }`,
      Object.fromEntries(batch.map((url, index) => [`u${index}`, url])),
      Resources,
    );

    for (const [index, url] of batch.entries()) {
      const node = result[`r${index}`] ?? null;

      current.set(
        url,
        node !== null &&
          (node.__typename === "PullRequest" || node.__typename === "Issue")
          ? yield* decodeItem(node).pipe(
              Effect.map((item) => (item.state === "OPEN" ? item : null)),
            )
          : null,
      );
    }
  }

  return current;
});

/**
 * The pull requests and issues the page holds that no search found this run,
 * which only a read of their own pages can say are still open. A
 * notification's own item has no page to read: the notifications say.
 */
export const leftoversOf = (
  held: ReadonlyArray<Pick<Domain.AttentionItem, "url" | "kind">>,
  found: ReadonlyMap<string, unknown>,
) =>
  held.flatMap((item) =>
    item.kind === "notification" || found.has(item.url) ? [] : [item.url],
  );

/** Whether an author is a bot, such as Renovate or a CI app. */
const isBot = (author: typeof Author.Type) =>
  author === null ||
  author.__typename === "Bot" ||
  /\[bot\]$/i.test(author.login);

const time = (value: string | null | undefined) => Date.parse(value ?? "") || 0;

const same = (a: string | undefined, b: string) =>
  a !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * More reviewers asked at once than this is a request to every code owner,
 * such as a pull request opened against the wrong branch, not one to you.
 */
const massRequest = 10;

/**
 * Whether a pull request's review is asked of you now: `you` when it is,
 * `mass` when it's one of more than `massRequest` asked at once, or null.
 * `searched` is a search's word that it's asked of you or a team of yours,
 * for when the teams you're in couldn't be read.
 */
export const requestFor = (
  requests: typeof ReviewRequests.Type,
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
 * Whether Copilot's latest review recommends approving the pull request as
 * it is now: on its current head commit, with no open issues. Copilot
 * reviews once unless it's set to review every push, so a verdict on an
 * older commit doesn't count. Its overview is text, opening with a marker
 * and a heading such as `### 🟢 Approval recommended`.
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

/**
 * Where an item comes in the review queue: the place in `priorityLabels` of
 * the first it carries, or null with none, matched without regard to case.
 */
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

const passedOf = (counts: typeof Counts.Type | null | undefined) =>
  (counts ?? [])
    .filter((each) => passed.has(each.state))
    .reduce((total, each) => total + each.count, 0);

/** What GitHub's own lists show of a pull request or issue. */
export const githubOf = (node: Pull | Issue): Domain.AttentionGitHub => {
  const rollup =
    node.__typename === "PullRequest"
      ? (node.commits.nodes.at(-1)?.commit.statusCheckRollup ?? null)
      : null;

  const contexts = rollup?.contexts;

  return {
    createdAt: time(node.createdAt),
    avatar: node.author?.avatarUrl ?? null,
    comments: node.comments.totalCount ?? 0,
    labelColors: Object.fromEntries(
      (node.labels?.nodes ?? []).flatMap((label) =>
        label?.color === undefined ? [] : [[label.name, label.color]],
      ),
    ),
    review: node.__typename === "PullRequest" ? node.reviewDecision : null,
    checks:
      rollup === null || contexts === undefined
        ? null
        : {
            state: rollup.state,
            passed:
              passedOf(contexts.checkRunCountsByState) +
              passedOf(contexts.statusContextCountsByState),
            total: contexts.totalCount,
          },
  };
};

/** What's known of an item before its notification and base are read. */
interface Read {
  readonly item: Omit<
    Domain.AttentionFound,
    "work" | "fingerprint" | "workspace"
  >;
  /** For your own open pull request: what to compare its base with. */
  readonly base: {
    readonly head: string;
    readonly branch: string;
  } | null;
  /**
   * When you commented or reviewed, while that's the latest from anyone but
   * a bot; null when someone else spoke after you, or you haven't.
   */
  readonly answeredAt: number | null;
}

/**
 * A pull request or issue's signals and who acted last, from the person
 * Upkeep works for's point of view. Most signals only come up on their own
 * items; a review request comes up on anyone's, unless it's withdrawn or one
 * of a mass request. `teams` are yours, by `org/slug` in lower case. Someone
 * else's pull request you can merge joins the review queue once it's clear to
 * review, ordered by `priorityLabels`.
 */
export const read = (
  node: Pull | Issue,
  you: string,
  reviewRequested: boolean,
  teams: ReadonlySet<string>,
  priorityLabels: ReadonlyArray<string> = [],
): Read => {
  const yours = same(node.author?.login, you);
  const signals: Array<Domain.Signal> = [];

  const labels = (node.labels?.nodes ?? []).flatMap((label) =>
    label === null ? [] : [label.name],
  );

  const signal = (kind: Domain.SignalKind, detail: string | null = null) =>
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
  ].sort((a, b) => b.at - a.at);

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

  let base: Read["base"] = null;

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

    // Your approval of the code as it is now is your part done, so it leaves
    // the review queue until a new commit comes
    const youApproved = node.latestReviews.nodes.some(
      (review) =>
        review !== null &&
        review.state === "APPROVED" &&
        same(review.author?.login, you) &&
        review.commit?.oid === node.headRefOid,
    );

    // A pull request that follows another, such as docs for a code change,
    // waits until its parent merges, so you don't review a change that may
    // still move
    const parentOpen =
      labels.some((label) => same(label, "has-parent")) &&
      !labels.some((label) => same(label, "parent-merged"));

    // Someone else's that you can merge, with nothing in the way of a
    // review: checks passed, no conflicts, no changes asked for, and no
    // thread still open on the code as it is now. A bot's, such as a
    // dependency update, is left to its own automation, and one already
    // approved, by you or anyone, waits only on a merge, not on you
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
      const agreed = (node.closingIssuesReferences?.nodes ?? []).some(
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
      else base = { head: node.headRefOid, branch: node.baseRefName };

      // In your own repositories nobody else reviews, so a green pull
      // request with no review asked of anyone waits only on you to merge it.
      // Elsewhere a required review still to come, or no right to merge,
      // leaves it waiting on a maintainer instead.
      const reviewWaiting = node.reviewRequests.nodes.some(
        (request) => request !== null,
      );

      if (
        !node.isDraft &&
        canMerge &&
        node.mergeable !== "CONFLICTING" &&
        (checks === undefined || checks === "SUCCESS") &&
        node.reviewDecision !== "CHANGES_REQUESTED" &&
        node.reviewDecision !== "REVIEW_REQUIRED" &&
        (node.reviewDecision === "APPROVED" || !reviewWaiting)
      )
        signal("ready");
    }
  }

  return {
    item: {
      url: node.url,
      kind: node.__typename === "PullRequest" ? "pull" : "issue",
      repo: node.repository.nameWithOwner,
      number: node.number,
      title: node.title,
      author: node.author?.login ?? null,
      yours,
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
      notification: null,
      crossover: false,
      priority: priorityOf(labels, priorityLabels),
      github: githubOf(node),
    },
    base,
    answeredAt: last !== undefined && same(last.who, you) ? last.at : null,
  };
};

const urls = (linked: typeof Urls.Type | undefined) =>
  (linked?.nodes ?? []).flatMap((node) => (node === null ? [] : [node.url]));

/**
 * How the pull requests and issues found tie together: a pull request and
 * the issues it closes, an issue and its parent, sub-issues and blockers, and
 * a stack, where one pull request's base is another's branch in the same
 * repository. The server keeps which pull requests are in a stack.
 */
export const relationsOf = (
  nodes: ReadonlyArray<Pull | Issue>,
): Array<Domain.AttentionRelation> => {
  const branches = new Map<string, string>();

  for (const node of nodes) {
    if (node.__typename === "PullRequest" && node.headRefName !== undefined) {
      branches.set(
        `${node.repository.nameWithOwner.toLowerCase()}:${node.headRefName}`,
        node.url,
      );
    }
  }

  return nodes.flatMap((node) => {
    const linked =
      node.__typename === "PullRequest"
        ? [
            ...urls(node.closingIssuesReferences),
            branches.get(
              `${node.repository.nameWithOwner.toLowerCase()}:${node.baseRefName}`,
            ),
          ]
        : [node.parent?.url, ...urls(node.subIssues), ...urls(node.blockedBy)];

    return linked.flatMap((to) =>
      to === undefined || to === node.url ? [] : [{ from: node.url, to }],
    );
  });
};

const Thread = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  unread: Schema.Boolean,
  updated_at: Schema.String,
  subject: Schema.Struct({
    title: Schema.String,
    url: Schema.NullOr(Schema.String),
    type: Schema.String,
  }),
  repository: Schema.Struct({ full_name: Schema.String }),
});

type Thread = typeof Thread.Type;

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
 * it's still asked of you and not one of a mass request, when `request` says
 * so; undefined when that couldn't be read, which keeps it. Only a mention of
 * you is one: a team's is everyone in it, such as a code owners team pinged
 * on every pull request in its area, so it stays a notification only.
 * `answeredAt` is when you last spoke on its item, while nobody has since: a
 * reply from then on settles the mention and the unread, as a notification
 * stays unread when you answer from anywhere but its page.
 */
export const notificationSignals = (
  thread: Pick<Thread, "unread" | "reason" | "updated_at">,
  request: ReturnType<typeof requestFor> | undefined,
  answeredAt: number | null = null,
): Array<Domain.Signal> => {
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

const Teams = Schema.Struct({
  viewer: Schema.Struct({
    organizations: Schema.Struct({
      nodes: Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            teams: Schema.Struct({
              nodes: Schema.Array(
                Schema.NullOr(Schema.Struct({ combinedSlug: Schema.String })),
              ),
            }),
          }),
        ),
      ),
    }),
  }),
});

/** The teams you're in, by `org/slug` in lower case. */
const teamsOf = Effect.fnUntraced(function* (login: string) {
  const { viewer } = yield* Graphql.query(
    `query ($login: String!) {
      viewer {
        organizations(first: 50) {
          nodes { teams(first: 100, userLogins: [$login]) { nodes { combinedSlug } } }
        }
      }
    }`,
    { login },
    Teams,
  );

  return new Set(
    viewer.organizations.nodes.flatMap((org) =>
      (org?.teams.nodes ?? []).flatMap((team) =>
        team === null ? [] : [team.combinedSlug.toLowerCase()],
      ),
    ),
  );
});

/** A pull request's page, as its repository and number. */
const pullOf = (url: string) => {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(
    url,
  );

  return match?.[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined
    ? null
    : { owner: match[1], name: match[2], number: Number(match[3]) };
};

/** How many pull requests one query reads the review requests of. */
const requestsPerQuery = 25;

const PullRequests = Schema.Record(
  Schema.String,
  Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({ reviewRequests: ReviewRequests }),
      ),
    }),
  ),
);

/**
 * Who each pull request's review is asked of now, by page, read in batches
 * of aliased queries, for review request notifications no search found.
 */
const reviewRequestsOf = Effect.fnUntraced(function* (
  urls: ReadonlyArray<string>,
) {
  const pulls = urls.flatMap((url) => {
    const pull = pullOf(url);

    return pull === null ? [] : [{ url, ...pull }];
  });

  const found = new Map<string, typeof ReviewRequests.Type>();

  for (let start = 0; start < pulls.length; start += requestsPerQuery) {
    const batch = pulls.slice(start, start + requestsPerQuery);

    const fields = batch.map(
      (pull, index) =>
        `p${index}: repository(owner: ${JSON.stringify(pull.owner)}, name: ${JSON.stringify(pull.name)}) {
          pullRequest(number: ${pull.number}) { reviewRequests(first: 20) { ${reviewRequestFields} } }
        }`,
    );

    const result = yield* Graphql.query(
      `query { ${fields.join("\n")} }`,
      {},
      PullRequests,
    );

    batch.forEach((pull, index) => {
      const requests = result[`p${index}`]?.pullRequest?.reviewRequests;

      if (requests !== undefined) found.set(pull.url, requests);
    });
  }

  return found;
});

const Compare = Schema.Struct({
  ahead_by: Schema.Int,
  files: Schema.optionalKey(
    Schema.Array(Schema.Struct({ filename: Schema.String })),
  ),
});

const Files = Schema.Array(Schema.Struct({ filename: Schema.String }));

/**
 * The files the base branch changed since a pull request's head that the
 * pull request also touches. Both reads are conditional, so an unmoved base
 * costs nothing.
 */
const baseOverlap = Effect.fnUntraced(function* (
  kept: Kept.Kept,
  repo: string,
  number: number,
  base: NonNullable<Read["base"]>,
) {
  const compare = yield* kept
    .get({ endpoint: `repos/${repo}/compare/${base.head}...${base.branch}` })
    .pipe(
      Effect.flatMap(({ value }) => Schema.decodeUnknownEffect(Compare)(value)),
    );

  if (compare.ahead_by === 0) return [];

  const moved = new Set((compare.files ?? []).map((file) => file.filename));

  const touched = yield* kept
    .get({
      endpoint: `repos/${repo}/pulls/${number}/files`,
      query: { per_page: 100 },
    })
    .pipe(
      Effect.flatMap(({ value }) => Schema.decodeUnknownEffect(Files)(value)),
    );

  return touched.map((file) => file.filename).filter((name) => moved.has(name));
});

/** Whether it's work time, from the configured check, or null without one. */
export const workTimeOf = Effect.fnUntraced(function* (
  settings: Settings.Attention | undefined,
) {
  const [program, ...args] = settings?.workTime?.command ?? [];

  if (program === undefined) return null;

  return yield* run(program, args, { cwd: homedir(), trusted: homedir() }).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ work: Schema.Boolean })),
      ),
    ),
    Effect.map(({ work }) => work),
    Effect.catchCause((cause) =>
      RunLog.warn(
        `Couldn't tell whether it's work time: ${reason(cause)}`,
      ).pipe(Effect.as(null)),
    ),
  );
});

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

const Contents = Schema.Struct({ content: Schema.String });

/**
 * The `integration: <name>` labels of the components a CODEOWNERS file
 * names you on, such as `homeassistant/components/lyric/ @you`.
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

/** The labels of the integrations each repository's CODEOWNERS names you on. */
const ownedIntegrations = Effect.fnUntraced(function* (
  kept: Kept.Kept,
  repos: ReadonlyArray<string>,
  login: string,
) {
  const labels = new Set<string>();

  for (const repo of repos) {
    const file = yield* kept
      .get({ endpoint: `repos/${repo}/contents/CODEOWNERS` })
      .pipe(
        Effect.flatMap(({ value }) =>
          Schema.decodeUnknownEffect(Contents)(value),
        ),
        Effect.map(({ content }) =>
          Buffer.from(content, "base64").toString("utf8"),
        ),
        Effect.catchCause((cause) =>
          RunLog.warn(
            `Couldn't read ${repo}'s CODEOWNERS: ${reason(cause)}`,
          ).pipe(Effect.as("")),
        ),
      );

    for (const label of ownedIn(file, login)) labels.add(label);
  }

  return labels;
});

const User = Schema.Struct({ login: Schema.String });

export const attention = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = (yield* Settings.load()).attention;
  const staleDays = settings?.staleDays ?? 14;
  const now = yield* Clock.currentTimeMillis;
  const kept = yield* Kept.make("attention");
  const { login } = yield* Api.json({ endpoint: "user", method: "GET" }, User);

  // A repository tracked only for the wiki to read isn't one you look after,
  // so its pull requests and issues stay out
  const repos = yield* Effect.forEach(
    Catalogue.jobs.filter(
      (job) => job.tracked && job.id !== Catalogue.wikiSurvey.id,
    ),
    (job) => reporter.repos(job.id),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((each) => [...new Set(each.flat())]));

  // A review asked of a team of yours is asked of you; without them, only
  // what's asked of you by name, or a search's word, counts
  const teams = yield* teamsOf(login).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't read your teams: ${reason(cause)}`).pipe(
        Effect.as(new Set<string>()),
      ),
    ),
  );

  const since = new Date(now - staleDays * day).toISOString().slice(0, 10);

  const priorityLabels = settings?.priorityLabels ?? [];

  // The integrations you maintain in a work project count as crossover
  // wherever their label is, and their open items are followed
  const codeowners = settings?.crossover?.codeowners ?? [];
  const owned = yield* ownedIntegrations(kept, codeowners, login);

  const ownedSearches = [
    ...new Set(codeowners.map((repo) => repo.split("/")[0] ?? repo)),
  ].flatMap((org) =>
    labelSearches([...owned], `org:${org} is:open archived:false`),
  );

  // Review searches go last, so whatever another search found stays as it is
  const searches = [
    { q: "is:open involves:@me archived:false", reviews: false },
    { q: "is:open is:pr review-requested:@me archived:false", reviews: true },
    ...repoSearches(repos, "is:open archived:false").map((q) => ({
      q,
      reviews: false,
    })),
    ...(settings?.searches ?? []).map((q) => ({
      q: q.replaceAll("{since}", since),
      reviews: false,
    })),
    ...ownedSearches.map((q) => ({ q, reviews: false })),
  ].map((search) => ({ ...search, reviewOnly: false }));

  searches.push(
    ...(settings?.reviewSearches ?? []).map((q) => ({
      q: q.replaceAll("{since}", since),
      reviews: false,
      reviewOnly: true,
    })),
  );

  // A search that failed leaves what it would have found unknown, until each
  // item the server holds and no search found is read by its own page
  let searched = true;
  let notified = true;
  const found = new Map<string, Read>();

  // What each was read as, for how they tie together
  const nodesRead = new Map<string, Pull | Issue>();

  const ignoredLabels = new Set(
    (settings?.ignoreLabels ?? []).map((name) => name.toLowerCase()),
  );

  // Left out by label, so their notifications are too
  const ignored = new Set<string>();

  for (const search of searches) {
    const nodes = yield* searchAll(search.q).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't search ${search.q}: ${reason(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              searched = false;
            }),
          ),
          Effect.as([]),
        ),
      ),
    );

    for (const node of nodes) {
      if (
        node.labels?.nodes.some(
          (label) =>
            label !== null && ignoredLabels.has(label.name.toLowerCase()),
        )
      ) {
        ignored.add(node.url);

        continue;
      }

      // A review request found once stays, whichever search finds it again
      const earlier = found.get(node.url);

      const reviews =
        search.reviews ||
        (earlier?.item.signals.some((s) => s.kind === "review-requested") ??
          false);

      const entry = read(node, login, reviews, teams, priorityLabels);

      // A review search only brings in what's in the review queue, so a busy
      // repository's other pull requests don't fill Watching
      if (
        search.reviewOnly &&
        earlier === undefined &&
        !entry.item.signals.some(
          (s) => s.kind === "approvable" || s.kind === "reviewable",
        )
      )
        continue;

      found.set(node.url, entry);
      nodesRead.set(node.url, node);
    }
  }

  yield* RunLog.info(
    `Found ${found.size} pull requests and issues in ${searches.length} searches`,
  );

  // With a search failed, what the page holds that no search found is read
  // by its own page: one still open keeps its place with what it shows now,
  // and one closed or merged since goes, rather than staying until a run
  // where every search works
  if (!searched) {
    const rechecked = yield* reporter.attentionPage().pipe(
      Effect.map((page) => leftoversOf(page.items, found)),
      Effect.flatMap((urls) => currentOf(urls)),
      Effect.tap((current) =>
        RunLog.info(
          `Read ${current.size} items no search found by their own pages: ${[...current.values()].filter((node) => node === null).length} closed or gone`,
        ),
      ),
      Effect.map(Option.some),
      Effect.catchCause((cause) =>
        RunLog.warn(
          `Couldn't read the items no search found: ${reason(cause)}`,
        ).pipe(Effect.as(Option.none())),
      ),
    );

    if (Option.isSome(rechecked)) {
      for (const node of rechecked.value.values()) {
        if (node === null) continue;

        if (
          node.labels?.nodes.some(
            (label) =>
              label !== null && ignoredLabels.has(label.name.toLowerCase()),
          )
        ) {
          ignored.add(node.url);

          continue;
        }

        found.set(node.url, read(node, login, false, teams, priorityLabels));
        nodesRead.set(node.url, node);
      }

      searched = true;
    }
  }

  // Your own pull requests whose base moved under files they touch
  const bases = [...found.values()]
    .filter((entry) => entry.base !== null && entry.item.number !== null)
    .sort((a, b) => b.item.updatedAt - a.item.updatedAt)
    .slice(0, maxBaseChecks);

  yield* Effect.forEach(
    bases,
    (entry) =>
      baseOverlap(
        kept,
        entry.item.repo,
        entry.item.number ?? 0,
        entry.base ?? { head: "", branch: "" },
      ).pipe(
        Effect.map((files) => {
          if (files.length === 0) return;

          found.set(entry.item.url, {
            ...entry,
            item: {
              ...entry.item,
              signals: [
                ...entry.item.signals,
                {
                  kind: "base-moved",
                  detail: `${files.length} file${files.length === 1 ? "" : "s"}`,
                },
              ],
            },
          });
        }),
        Effect.catchCause((cause) =>
          RunLog.warn(
            `${entry.item.repo}#${entry.item.number}: couldn't compare with its base: ${reason(cause)}`,
          ),
        ),
      ),
    { concurrency: 4, discard: true },
  );

  // Unread notifications join their item, or stand as their own
  const threads = yield* kept
    .get({ endpoint: "notifications", query: { per_page: 50 } })
    .pipe(
      Effect.flatMap(({ value }) =>
        Schema.decodeUnknownEffect(Schema.Array(Thread))(value),
      ),
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't read notifications: ${reason(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              notified = false;
            }),
          ),
          Effect.as([]),
        ),
      ),
    );

  // A review request's notification stays after the request is withdrawn,
  // so for pull requests no search found, who's asked now is read afresh
  const requests = yield* reviewRequestsOf(
    threads.flatMap((thread) => {
      const url = pageOf(thread);

      return thread.reason === "review_requested" && !found.has(url)
        ? [url]
        : [];
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't read who's asked to review: ${reason(cause)}`).pipe(
        Effect.as(new Map<string, typeof ReviewRequests.Type>()),
      ),
    ),
  );

  for (const thread of threads) {
    const url = pageOf(thread);

    if (ignored.has(url)) continue;

    const notification = {
      id: thread.id,
      reason: thread.reason,
      unread: thread.unread,
      updatedAt: time(thread.updated_at),
    };

    const asked = requests.get(url);
    const earlier = found.get(url);

    const extra = notificationSignals(
      thread,
      asked === undefined ? undefined : requestFor(asked, login, teams),
      earlier?.answeredAt ?? null,
    );

    if (earlier !== undefined) {
      const kinds = new Set(earlier.item.signals.map((s) => s.kind));

      found.set(url, {
        ...earlier,
        item: {
          ...earlier.item,
          notification,
          signals: [
            ...earlier.item.signals,
            // A pull request's own read already says whether its review is
            // asked of you now, which the notification can't
            ...extra.filter(
              (s) =>
                !kinds.has(s.kind) &&
                !(
                  s.kind === "review-requested" && earlier.item.kind === "pull"
                ),
            ),
          ],
        },
      });

      continue;
    }

    found.set(url, {
      item: {
        url,
        kind: "notification",
        repo: thread.repository.full_name,
        number: null,
        title: thread.subject.title,
        author: null,
        yours: false,
        youActedLast: false,
        involved: true,
        activityAt: notification.updatedAt,
        updatedAt: notification.updatedAt,
        signals: extra,
        labels: [],
        notification,
        crossover: false,
        priority: null,
        github: null,
      },
      base: null,
      answeredAt: null,
    });
  }

  // A notification's page can be the repository's notifications, so its
  // repository's own page is matched too
  const matches = (
    item: Read["item"],
    sites: ReadonlyArray<string> | undefined,
  ) =>
    Domain.onSite(item.url, sites ?? []) ||
    Domain.onSite(`https://github.com/${item.repo}`, sites ?? []);

  // Personal work that touches work, by its site or an integration you
  // maintain, is personal first, even on a work site
  const crossover = (item: Read["item"]) =>
    matches(item, settings?.crossover?.sites) ||
    item.labels.some((label) => owned.has(label.toLowerCase()));

  // Each repository by your list's name for it, as its agent's workspace is
  const names = new Map(
    (yield* Names.listed).flatMap((entry) =>
      entry.github == null || entry.name.trim() === ""
        ? []
        : [[entry.github.toLowerCase(), entry.name.trim()] as const],
    ),
  );

  const items = [...found.values()].flatMap(
    ({ item }): Array<Domain.AttentionFound> =>
      matches(item, settings?.exclude)
        ? []
        : [
            {
              ...item,
              workspace: names.get(item.repo.toLowerCase()) ?? null,
              crossover: crossover(item),
              work: !crossover(item) && matches(item, settings?.work),
              // Everything that decides its section, so a move is kept
              fingerprint: JSON.stringify([
                item.updatedAt,
                item.title,
                item.involved,
                item.youActedLast,
                item.signals,
                item.notification?.updatedAt ?? null,
              ]),
            },
          ],
  );

  const sent = new Set(items.map((item) => item.url));
  const complete = searched && notified;

  const result = yield* reporter.attention({
    items,
    // Only from what's sent, so an excluded item doesn't join a group
    relations: relationsOf([...nodesRead.values()]).filter(
      (relation) => sent.has(relation.from) && !ignored.has(relation.to),
    ),
    complete,
    workTime: yield* workTimeOf(settings),
    staleDays,
  });

  yield* summary(
    `${items.length} items: ${result.added} new, ${result.changed} changed, ${result.gone} gone${complete ? "" : ", some searches failed"}`,
  );
}, Effect.scoped);
