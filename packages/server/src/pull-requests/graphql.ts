/**
 * What the Pull requests sheet reads from GitHub's GraphQL API about a pull
 * request or issue, by a search or by its own page: the documents, and the
 * schemas that decode their answers. The same fields serve both, so an item
 * read after an action reads as it did in the collection.
 */
import { GitHubDecodeError } from "@timmo001/effect-gh";
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";

/** How many results one page of a search reads. Each pull request carries Copilot's overview and its threads, and GitHub gives up on 50 of a busy repository's at once with a 502. */
export const pageSize = 25;

export const Author = Schema.NullOr(
  Schema.Struct({
    __typename: Schema.String,
    login: Schema.String,
    avatarUrl: Schema.optionalKey(Schema.String),
  }),
);

export type Author = typeof Author.Type;

const Event = Schema.Struct({ author: Author, createdAt: Schema.String });

/** Linked pull requests or issues. */
const Linked = Schema.Struct({
  nodes: Schema.Array(
    Schema.NullOr(
      Schema.Struct({
        url: Schema.String,
        number: Schema.Int,
        title: Schema.String,
        state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
        repository: Schema.Struct({ nameWithOwner: Schema.String }),
      }),
    ),
  ),
});

const Common = {
  url: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** `OPEN`, or how it ended: `CLOSED`, or `MERGED` for a pull request. */
  state: Schema.String,
  author: Author,
  repository: Schema.Struct({
    nameWithOwner: Schema.String,
    viewerPermission: Schema.NullOr(Schema.String),
  }),
  comments: Schema.Struct({
    totalCount: Schema.Int,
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
export const Counts = Schema.Array(
  Schema.Struct({ state: Schema.String, count: Schema.Int }),
);

/** Who a pull request's review is asked of now: people, or teams by `org/slug`. */
export const ReviewRequests = Schema.Struct({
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

export const reviewRequestFields = `
  totalCount
  nodes {
    requestedReviewer {
      ... on User { login }
      ... on Team { combinedSlug }
    }
  }
`;

export const Pull = Schema.Struct({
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
  headRefName: Schema.String,
  closingIssuesReferences: Linked,
  commits: Schema.Struct({
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          commit: Schema.Struct({
            committedDate: Schema.String,
            statusCheckRollup: Schema.NullOr(
              Schema.Struct({
                state: Schema.String,
                contexts: Schema.Struct({
                  totalCount: Schema.Int,
                  checkRunCountsByState: Schema.NullOr(Counts),
                  statusContextCountsByState: Schema.NullOr(Counts),
                }),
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
          commit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
        }),
      ),
    ),
  }),
});

export type Pull = typeof Pull.Type;

export const Issue = Schema.Struct({
  __typename: Schema.Literal("Issue"),
  ...Common,
  closedByPullRequestsReferences: Schema.optionalKey(Linked),
});

export type Issue = typeof Issue.Type;

export type Node = Pull | Issue;

const common = `
  url number title createdAt updatedAt state
  author { __typename login avatarUrl(size: 40) }
  repository { nameWithOwner viewerPermission }
  comments(last: 1) { totalCount nodes { author { __typename login } createdAt } }
  participants(first: 10) { nodes { login } }
  labels(first: 20) { nodes { name color } }
`;

const linked = "url number title state repository { nameWithOwner }";

/** What's read of a pull request or issue, by a search or by its page. */
export const fields = `
  __typename
  ... on PullRequest {
    ${common}
    isDraft mergeable reviewDecision authorAssociation
    headRefOid baseRefName headRefName
    copilotReview: reviews(author: "copilot-pull-request-reviewer[bot]", last: 1) {
      nodes { body commit { oid } }
    }
    closingIssuesReferences(first: 10) { nodes { ${linked} } }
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
    closedByPullRequestsReferences(first: 10) { nodes { ${linked} } }
  }
`;

export const searchDocument = `
  query ($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: ${pageSize}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }
`;

/** Only what the picker shows of what's open, so a whole account fits in a query or two. */
const openFields = `
  url number title isDraft updatedAt
  repository { nameWithOwner }
  author { login }
  labels(first: 20) { nodes { name } }
`;

export const openDocument = `
  query ($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on PullRequest { ${openFields} }
        ... on Issue { ${openFields.replace("isDraft ", "")} }
      }
    }
  }
`;

const OpenNode = Schema.Struct({
  __typename: Schema.Literals(["PullRequest", "Issue"]),
  url: Schema.NonEmptyString,
  number: Schema.Int,
  title: Schema.String,
  isDraft: Schema.optionalKey(Schema.Boolean),
  updatedAt: Schema.String,
  repository: Schema.Struct({ nameWithOwner: RepoSlug }),
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  labels: Schema.NullOr(
    Schema.Struct({
      nodes: Schema.Array(
        Schema.NullOr(Schema.Struct({ name: Schema.String })),
      ),
    }),
  ),
});

export const OpenPage = Schema.Struct({
  search: Schema.Struct({
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.Array(Schema.NullOr(OpenNode)),
  }),
});

/** A node of either kind, with its type name, before it's decoded as a pull request or an issue. */
export const Raw = Schema.StructWithRest(
  Schema.Struct({ __typename: Schema.String }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

export const Page = Schema.Struct({
  search: Schema.Struct({
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.Array(Schema.NullOr(Raw)),
  }),
});

const decodeUnknown = Schema.decodeUnknownEffect(Schema.Union([Pull, Issue]));

/** A node as a pull request or an issue; one that doesn't read is GitHub's answer not decoding. */
export const decodeNode = (node: typeof Raw.Type) =>
  decodeUnknown(node).pipe(
    Effect.mapError((cause) => new GitHubDecodeError({ cause })),
  );

/** Pages by the URLs given, which are aliased in one query each. */
export const resourcesDocument = (count: number) =>
  `query (${Array.from({ length: count }, (_, index) => `$u${index}: URI!`).join(", ")}) {
    ${Array.from({ length: count }, (_, index) => `r${index}: resource(url: $u${index}) { ${fields} }`).join("\n")}
  }`;

export const Resources = Schema.Record(Schema.String, Schema.NullOr(Raw));

export const Teams = Schema.Struct({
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

export const teamsDocument = `
  query ($login: String!) {
    viewer {
      organizations(first: 50) {
        nodes { teams(first: 100, userLogins: [$login]) { nodes { combinedSlug } } }
      }
    }
  }
`;

/** A notification thread, as GitHub's REST API lists it. */
export const Thread = Schema.Struct({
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

export type Thread = typeof Thread.Type;
