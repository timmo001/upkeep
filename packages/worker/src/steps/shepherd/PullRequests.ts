/**
 * Reading one of Shepherd's pull requests from GitHub, and what on it needs
 * a look: failed checks on its head, reviews, unresolved threads someone
 * else spoke last in, new comments and conflicts with its base. A light read
 * says whether anything moved; a full read finds what. Every event has a
 * key made of the pull request and the thing itself, so the same read twice
 * gives the same keys and one a fix took up is never found again.
 */
import { Api, GitHub, type GitHubError, Graphql } from "@timmo001/effect-gh";
import { ForkData, forkQuery, forkTarget } from "@upkeep/api/github/fork";
import { StepFailed } from "@upkeep/api/steps";
import { Effect, Predicate, Schema } from "effect";
import { githubFailure } from "../../runtime/GitHub.ts";
import { codeOwners, temporary } from "./Codeowners.ts";

const Author = Schema.NullOr(
  Schema.Struct({
    login: Schema.String,
    __typename: Schema.optionalKey(Schema.String),
  }),
);

const Comment = Schema.Struct({
  id: Schema.String,
  author: Author,
  authorAssociation: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.String,
  /** The review a thread's comment was left as part of. */
  pullRequestReview: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ id: Schema.String })),
  ),
});

export interface Comment extends Schema.Schema.Type<typeof Comment> {}

const Context = Schema.Struct({
  __typename: Schema.String,
  name: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  detailsUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  completedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  context: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  targetUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.optionalKey(Schema.String),
});

const Review = Schema.Struct({
  id: Schema.String,
  author: Author,
  authorAssociation: Schema.String,
  state: Schema.String,
  body: Schema.String,
  submittedAt: Schema.NullOr(Schema.String),
  url: Schema.String,
});

export interface Review extends Schema.Schema.Type<typeof Review> {}

const Thread = Schema.Struct({
  id: Schema.String,
  isResolved: Schema.Boolean,
  isOutdated: Schema.Boolean,
  path: Schema.String,
  line: Schema.NullOr(Schema.Int),
  comments: Schema.Struct({ nodes: Schema.Array(Comment) }),
});

export interface Thread extends Schema.Schema.Type<typeof Thread> {}

const baseFields =
  "number title url state updatedAt merged mergeable mergeStateStatus headRefOid headRefName baseRefName isCrossRepository maintainerCanModify headRepository { nameWithOwner } stack { number size entries(first: 50) { nodes { position pullRequest { number } } } }";

/** A pull request's GitHub stack as a read has it, every entry merged ones too. */
const GitHubStack = Schema.NullOr(
  Schema.Struct({
    number: Schema.Int,
    size: Schema.Int,
    entries: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          position: Schema.Int,
          pullRequest: Schema.NullOr(Schema.Struct({ number: Schema.Int })),
        }),
      ),
    }),
  }),
);

/** Where a pull request sits in its GitHub stack. */
export interface Place {
  readonly number: number;
  readonly size: number;
  readonly position: number;
}

const placeOf = (
  number: number,
  stack: typeof GitHubStack.Type | undefined,
): Place | null => {
  if (stack === undefined || stack === null) return null;

  const entry = stack.entries.nodes.find(
    (node) => node.pullRequest?.number === number,
  );

  return entry === undefined
    ? null
    : { number: stack.number, size: stack.size, position: entry.position };
};

const Light = {
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  updatedAt: Schema.String,
  merged: Schema.Boolean,
  mergeable: Schema.String,
  mergeStateStatus: Schema.String,
  headRefOid: Schema.String,
  headRefName: Schema.String,
  baseRefName: Schema.String,
  isCrossRepository: Schema.Boolean,
  maintainerCanModify: Schema.Boolean,
  headRepository: Schema.NullOr(
    Schema.Struct({ nameWithOwner: Schema.String }),
  ),
  stack: Schema.optionalKey(GitHubStack),
};

const DefaultBranch = Schema.NullOr(Schema.Struct({ name: Schema.String }));

const LightData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      defaultBranchRef: DefaultBranch,
      pullRequest: Schema.NullOr(
        Schema.Struct({
          ...Light,
          commits: Schema.Struct({
            nodes: Schema.Array(
              Schema.Struct({
                commit: Schema.Struct({
                  statusCheckRollup: Schema.NullOr(
                    Schema.Struct({ state: Schema.String }),
                  ),
                }),
              }),
            ),
          }),
        }),
      ),
    }),
  ),
});

const Files = Schema.NullOr(
  Schema.Struct({
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.Array(Schema.Struct({ path: Schema.String })),
  }),
);

const FilesData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(Schema.Struct({ files: Files })),
    }),
  ),
});

const filesDocument = `
query ($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path } }
    }
  }
}
`;

/** How many of a pull request's changed files are read to find their owners. */
const filesReach = 300;

const FullData = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({
      defaultBranchRef: DefaultBranch,
      pullRequest: Schema.NullOr(
        Schema.Struct({
          ...Light,
          author: Author,
          files: Files,
          commits: Schema.Struct({
            nodes: Schema.Array(
              Schema.Struct({
                commit: Schema.Struct({
                  statusCheckRollup: Schema.NullOr(
                    Schema.Struct({
                      state: Schema.String,
                      contexts: Schema.Struct({
                        nodes: Schema.Array(Context),
                      }),
                    }),
                  ),
                }),
              }),
            ),
          }),
          reviews: Schema.Struct({ nodes: Schema.Array(Review) }),
          reviewThreads: Schema.Struct({ nodes: Schema.Array(Thread) }),
          comments: Schema.Struct({ nodes: Schema.Array(Comment) }),
        }),
      ),
    }),
  ),
});

export const lightDocument = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequest(number: $number) {
      ${baseFields}
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
}
`;

export const fullDocument = `
query ($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequest(number: $number) {
      ${baseFields}
      author { __typename login }
      files(first: 100) { pageInfo { hasNextPage endCursor } nodes { path } }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl completedAt }
                  ... on StatusContext { context state targetUrl createdAt }
                }
              }
            }
          }
        }
      }
      reviews(last: 50) {
        nodes { id author { __typename login } authorAssociation state body submittedAt url }
      }
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) {
            nodes { id author { __typename login } authorAssociation body createdAt url pullRequestReview { id } }
          }
        }
      }
      comments(last: 50) {
        nodes { id author { __typename login } authorAssociation body createdAt url }
      }
    }
  }
}
`;

/** A pull request that wasn't there to read, such as one deleted or out of reach. */
export class PullRequestMissing extends Schema.TaggedError<PullRequestMissing>()(
  "PullRequestMissing",
  { repo: Schema.String, number: Schema.Int },
) {
  override get message() {
    return `${this.repo}#${this.number} couldn't be read`;
  }
}

/** A read's failure as the step's. */
export const readFailure = (error: GitHubError | PullRequestMissing) =>
  Predicate.isTagged(error, "PullRequestMissing")
    ? new StepFailed({
        step: "shepherd",
        message: error.message,
        transient: false,
      })
    : githubFailure("shepherd", error);

/** Where a pull request stands, from a light read. */
export interface Glance {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  /** When a review, comment, push or other change to it was last made. */
  readonly updatedAt: string;
  readonly mergeable: string;
  /** Such as CLEAN, BEHIND, DIRTY or BLOCKED. */
  readonly mergeState: string;
  readonly head: string;
  readonly branch: string;
  /** The branch it merges into. */
  readonly base: string;
  /** The repository's default branch; a pull request into another is stacked. */
  readonly defaultBranch: string | null;
  /** Whether its branch is on a fork. */
  readonly fork: boolean;
  /** The repository its branch is on, as `owner/name`, or null when that's gone. */
  readonly headRepo: string | null;
  /** Whether the base repository's maintainers may push to a fork's branch. */
  readonly maintainersCanPush: boolean;
  /** The checks on its head, such as SUCCESS, PENDING or FAILURE; NONE without any. */
  readonly checks: string;
  /** Its place in its GitHub stack, or null outside one. */
  readonly stack: Place | null;
}

/** A check on the head commit, as a read finds it. */
export interface Check {
  readonly name: string;
  /** SUCCESS, FAILURE, PENDING and the rest, from a check run's conclusion or a status's state. */
  readonly state: string;
  readonly url: string | null;
  readonly at: string | null;
}

/** Everything a full read finds on a pull request. */
export interface Full extends Glance {
  readonly viewer: string;
  /** Who opened it, or null when their account is gone. */
  readonly author: string | null;
  /** The files it changes, as far as {@link filesReach}. */
  readonly files: ReadonlyArray<string>;
  readonly checksRun: ReadonlyArray<Check>;
  readonly reviews: ReadonlyArray<Review>;
  readonly threads: ReadonlyArray<Thread>;
  readonly comments: ReadonlyArray<Comment>;
}

const variables = (repo: string, number: number) => {
  const [owner = "", name = ""] = repo.split("/");

  return { owner, name, number };
};

/**
 * What a pass compares to tell whether anything moved since the last full read:
 * the head, its checks, when the pull request was last updated and whether it
 * conflicts, which can change as the base moves without the rest doing so.
 * While GitHub works that out it reads UNKNOWN, so the `last` mark's answer
 * stands.
 */
export const markOf = (glance: Glance, last?: string) => {
  const conflicts =
    glance.mergeable === "UNKNOWN"
      ? last?.endsWith(":conflict") === true
      : glance.mergeable === "CONFLICTING";

  return `${glance.head}:${glance.checks}:${glance.updatedAt}${conflicts ? ":conflict" : ""}`;
};

/** Where a pull request stands, in one small query. */
export const glance = Effect.fnUntraced(function* (
  repo: string,
  number: number,
) {
  const data = yield* Graphql.query(
    lightDocument,
    variables(repo, number),
    LightData,
  );

  const pull = data.repository?.pullRequest;

  if (pull === null || pull === undefined)
    return yield* new PullRequestMissing({ repo, number });

  return {
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: pull.state,
    updatedAt: pull.updatedAt,
    mergeable: pull.mergeable,
    mergeState: pull.mergeStateStatus,
    head: pull.headRefOid,
    branch: pull.headRefName,
    base: pull.baseRefName,
    defaultBranch: data.repository?.defaultBranchRef?.name ?? null,
    fork: pull.isCrossRepository,
    headRepo: pull.headRepository?.nameWithOwner ?? null,
    maintainersCanPush: pull.maintainerCanModify,
    checks: pull.commits.nodes[0]?.commit.statusCheckRollup?.state ?? "NONE",
    stack: placeOf(pull.number, pull.stack),
  } satisfies Glance;
});

/** The fork to push a pull request's branch to, or why it can't be; ask with the user's own client. */
export const forkPush = Effect.fnUntraced(function* (
  repo: string,
  number: number,
) {
  const data = yield* Graphql.query(
    forkQuery,
    variables(repo, number),
    ForkData,
  );

  const pull = data.repository?.pullRequest;

  if (pull === null || pull === undefined)
    return yield* new PullRequestMissing({ repo, number });

  return forkTarget(pull.headRepository, data.viewer.login);
});

/**
 * Each check once, by name: a workflow run again on the same commit, or one
 * a newer run superseded, leaves its old checks in the list, so the latest
 * of each counts, and one still running beats any that finished.
 */
export const latestChecks = (checks: ReadonlyArray<Check>) => {
  const latest = new Map<string, Check>();

  const rank = (check: Check) =>
    check.state === "PENDING" ? Infinity : Date.parse(check.at ?? "") || 0;

  for (const check of checks) {
    const kept = latest.get(check.name);

    if (kept === undefined || rank(check) >= rank(kept))
      latest.set(check.name, check);
  }

  return [...latest.values()];
};

/** Everything on a pull request: its checks, reviews, threads and comments. */
export const read = Effect.fnUntraced(function* (repo: string, number: number) {
  const data = yield* Graphql.query(
    fullDocument,
    variables(repo, number),
    FullData,
  );

  const pull = data.repository?.pullRequest;

  if (pull === null || pull === undefined)
    return yield* new PullRequestMissing({ repo, number });

  const rollup = pull.commits.nodes[0]?.commit.statusCheckRollup ?? null;
  const files = (pull.files?.nodes ?? []).map((file) => file.path);
  let page = pull.files?.pageInfo;

  while (page?.hasNextPage && page.endCursor && files.length < filesReach) {
    const more = yield* Graphql.query(
      filesDocument,
      { ...variables(repo, number), after: page.endCursor },
      FilesData,
    );

    const next = more.repository?.pullRequest?.files;

    files.push(...(next?.nodes ?? []).map((file) => file.path));
    page = next?.pageInfo;
  }

  return {
    viewer: data.viewer.login,
    author: pull.author?.login ?? null,
    files,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: pull.state,
    updatedAt: pull.updatedAt,
    mergeable: pull.mergeable,
    mergeState: pull.mergeStateStatus,
    head: pull.headRefOid,
    branch: pull.headRefName,
    base: pull.baseRefName,
    defaultBranch: data.repository?.defaultBranchRef?.name ?? null,
    fork: pull.isCrossRepository,
    headRepo: pull.headRepository?.nameWithOwner ?? null,
    maintainersCanPush: pull.maintainerCanModify,
    checks: rollup?.state ?? "NONE",
    stack: placeOf(pull.number, pull.stack),
    checksRun: latestChecks(
      (rollup?.contexts.nodes ?? []).map((context): Check =>
        context.__typename === "CheckRun"
          ? {
              name: context.name ?? "check",
              state:
                context.status === "COMPLETED"
                  ? (context.conclusion ?? "NEUTRAL")
                  : "PENDING",
              url: context.detailsUrl ?? null,
              at: context.completedAt ?? null,
            }
          : {
              name: context.context ?? "status",
              state: context.state ?? "PENDING",
              url: context.targetUrl ?? null,
              at: context.createdAt ?? null,
            },
      ),
    ),
    reviews: pull.reviews.nodes,
    threads: pull.reviewThreads.nodes,
    comments: pull.comments.nodes,
  } satisfies Full;
});

/** One pull request in a stack, as the agent is told of it. */
export interface Layer {
  readonly number: number;
  readonly title: string;
  readonly branch: string;
}

/**
 * The stack a pull request is in, bottom first, with the branch the bottom
 * one merges into. One on its own is a stack of one.
 */
export interface Stack {
  readonly trunk: string;
  readonly layers: ReadonlyArray<Layer>;
}

const LayerNodes = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequests: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            number: Schema.Int,
            title: Schema.String,
            headRefName: Schema.String,
            baseRefName: Schema.String,
            isCrossRepository: Schema.Boolean,
          }),
        ),
      }),
    }),
  ),
});

const layerFields =
  "nodes { number title headRefName baseRefName isCrossRepository }";

const belowDocument = `
query ($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $branch, states: OPEN, first: 5) { ${layerFields} }
  }
}
`;

const aboveDocument = `
query ($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(baseRefName: $branch, states: OPEN, first: 5) { ${layerFields} }
  }
}
`;

/** How far a stack is followed each way. */
const stackReach = 10;

/** A pull request as a stack of one. */
export const alone = (pull: Glance): Stack => ({
  trunk: pull.base,
  layers: [{ number: pull.number, title: pull.title, branch: pull.branch }],
});

/**
 * The stack a pull request is in, followed through the open pull requests of
 * the same repository: down through each one whose branch it merges into
 * until the default branch, and up through each one that merges into its
 * branch. A branch with more than one on it ends the walk that way, as the
 * stack isn't a line there. A fork's pull request is a stack of one.
 */
export const stackOf = Effect.fnUntraced(function* (
  repo: string,
  pull: Glance,
) {
  if (pull.fork) return alone(pull);

  const [owner = "", name = ""] = repo.split("/");

  const next = (document: string, branch: string) =>
    Graphql.query(document, { owner, name, branch }, LayerNodes).pipe(
      Effect.map((data) => {
        const found = (data.repository?.pullRequests.nodes ?? []).filter(
          (node) => !node.isCrossRepository,
        );

        return found.length === 1 ? found[0] : undefined;
      }),
    );

  const below: Array<Layer> = [];
  let trunk = pull.base;

  while (trunk !== pull.defaultBranch && below.length < stackReach) {
    const found = yield* next(belowDocument, trunk);

    if (found === undefined) break;

    below.unshift({
      number: found.number,
      title: found.title,
      branch: found.headRefName,
    });
    trunk = found.baseRefName;
  }

  const above: Array<Layer> = [];
  let top = pull.branch;

  while (above.length < stackReach) {
    const found = yield* next(aboveDocument, top);

    if (found === undefined) break;

    above.push({
      number: found.number,
      title: found.title,
      branch: found.headRefName,
    });
    top = found.headRefName;
  }

  return {
    trunk,
    layers: [...below, ...alone(pull).layers, ...above],
  } satisfies Stack;
});

/** A check's state that means it failed. */
export const failedStates: ReadonlySet<string> = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
]);

/** The logins Copilot reviews and comments as. */
const copilot: ReadonlySet<string> = new Set([
  "copilot",
  "copilot-pull-request-reviewer",
  "copilot-pull-request-reviewer[bot]",
  "github-copilot[bot]",
]);

/** Something someone said on a pull request; a thread's is its last reply. */
export type Said =
  | { readonly kind: "review"; readonly by: Review }
  | { readonly kind: "thread"; readonly by: Comment; readonly thread: Thread }
  | { readonly kind: "comment"; readonly by: Comment };

/** Whether what someone said counts, as {@link makeTrust} decides. */
export type Trust = (
  repo: string,
  pull: Full,
  said: Said,
) => Effect.Effect<boolean, GitHubError>;

const isBot = (author: typeof Author.Type) =>
  author !== null &&
  (author.__typename === "Bot" || author.login.toLowerCase().endsWith("[bot]"));

/** A bot or Copilot. An account that's gone is taken for a person. */
const botOrCopilot = (author: typeof Author.Type) =>
  author !== null && (isBot(author) || copilot.has(author.login.toLowerCase()));

/** What a person other than the viewer wrote. */
export interface Person {
  readonly login: string | null;
  readonly body: string;
  readonly url: string;
}

/**
 * Who's in what an item holds. Only a `bot-thread` takes a reply: a bot began
 * it, and no one but bots and the viewer has said anything in it. A person who
 * can't be read any more is null.
 */
export type Voice =
  | { readonly of: "person"; readonly person: Person | null }
  | { readonly of: "bot-thread" }
  | { readonly of: "other" };

interface Spoken {
  readonly author: typeof Author.Type;
  readonly body: string;
  readonly url: string;
}

const personIn = (
  spoken: ReadonlyArray<Spoken>,
  viewer: string,
): Person | undefined => {
  const found = spoken.find(
    (each) =>
      !botOrCopilot(each.author) &&
      each.author?.login.toLowerCase() !== viewer.toLowerCase(),
  );

  return found === undefined
    ? undefined
    : {
        login: found.author?.login ?? null,
        body: found.body,
        url: found.url,
      };
};

const threadVoice = (
  comments: ReadonlyArray<Spoken>,
  viewer: string,
): Voice => {
  const first = comments[0];
  const person = personIn(comments, viewer);

  if (person !== undefined) return { of: "person", person };

  return {
    of:
      first !== undefined && botOrCopilot(first.author)
        ? "bot-thread"
        : "other",
  };
};

/** Who's in the thread, review or comment an event's key names, as the pull request was read. One that isn't there is taken for a person's. */
export const voiceOf = (full: Full, key: string): Voice => {
  const parts = partsOf(key);

  if (parts?.kind === "thread") {
    const id = parts.id.split(":")[0];
    const thread = full.threads.find((each) => each.id === id);

    if (thread !== undefined)
      return threadVoice(thread.comments.nodes, full.viewer);
  } else {
    const found = (
      parts?.kind === "review" ? full.reviews : full.comments
    ).find((each) => each.id === parts?.id);

    if (found !== undefined) {
      const person = personIn([found], full.viewer);

      return person === undefined ? { of: "other" } : { of: "person", person };
    }
  }

  return { of: "person", person: null };
};

const threadDocument = `
query ($thread: ID!) {
  viewer { login }
  node(id: $thread) {
    ... on PullRequestReviewThread {
      comments(first: 100) {
        pageInfo { hasNextPage }
        nodes { id author { __typename login } body url }
      }
    }
  }
}
`;

const ThreadData = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  node: Schema.NullOr(
    Schema.Struct({
      comments: Schema.Struct({
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
        nodes: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            author: Author,
            body: Schema.String,
            url: Schema.String,
          }),
        ),
      }),
    }),
  ),
});

/**
 * A review thread as it is now, for the moment before anything is said or
 * resolved in it: who's in it, whether a reply may go, and the first person to
 * speak after `seen`, the last comment there was when the agent read it (any
 * person at all, when that one is gone). One with more comments than were read
 * isn't `whole`, and takes no reply. Undefined when there's no such thread.
 */
export const readThread = Effect.fnUntraced(function* (
  thread: string,
  seen: string,
) {
  const data = yield* Graphql.query(threadDocument, { thread }, ThreadData);

  if (data.node === null) return undefined;

  const { nodes, pageInfo } = data.node.comments;
  const viewer = data.viewer.login;
  const voice = threadVoice(nodes, viewer);
  const whole = !pageInfo.hasNextPage;

  return {
    voice,
    whole,
    open: voice.of === "bot-thread" && whole,
    since: personIn(
      nodes.slice(nodes.findIndex((each) => each.id === seen) + 1),
      viewer,
    ),
  };
});

/** Associations that never count where write access can't be read. */
const newcomers: ReadonlySet<string> = new Set([
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
]);

/**
 * A member's reviews that still ask for changes: not dismissed, and not
 * followed by an approval of theirs. A later comment leaves them asking.
 */
const changesAsked = (pull: Full, login: string): ReadonlySet<string> => {
  const theirs = pull.reviews.filter(
    (review) => review.author?.login.toLowerCase() === login,
  );

  return new Set(
    theirs
      .filter(
        (review) =>
          review.state === "CHANGES_REQUESTED" &&
          review.authorAssociation === "MEMBER" &&
          !theirs.some(
            (later) =>
              later.state === "APPROVED" &&
              timeOf(later.submittedAt, 0) >= timeOf(review.submittedAt, 0),
          ),
      )
      .map((review) => review.id),
  );
};

/** Whether what was said belongs to a review that still asks for changes. */
const asksForChanges = (pull: Full, login: string, said: Said) => {
  const asked = changesAsked(pull, login);

  if (said.kind === "review") return asked.has(said.by.id);

  return (
    said.kind === "thread" &&
    said.by.authorAssociation === "MEMBER" &&
    said.thread.comments.nodes.some((comment) =>
      asked.has(comment.pullRequestReview?.id ?? ""),
    )
  );
};

/**
 * Who Shepherd acts for: him, people with write access to the repository,
 * Copilot and the bots he added. Write access is asked of GitHub once per
 * person and repository. When GitHub won't say, the owner and the
 * repository's collaborators count; when it refuses to (403), so do the code
 * owners of the files changed and a member's review asking for changes. None
 * of that lets in a bot, the pull request's author or a newcomer. A failure
 * that may pass fails the read rather than deciding anything.
 */
export const makeTrust = Effect.fnUntraced(function* (
  bots: ReadonlyArray<string>,
) {
  const github = yield* GitHub;
  const added = new Set(bots.map((login) => login.toLowerCase()));

  const answers = new Map<
    string,
    "write" | "no-write" | "refused" | "unread"
  >();

  const owners = new WeakMap<Full, ReadonlySet<string>>();

  const permissionOf = Effect.fnUntraced(function* (
    repo: string,
    login: string,
  ) {
    const key = `${repo.toLowerCase()} ${login.toLowerCase()}`;
    const known = answers.get(key);

    if (known !== undefined) return known;

    const answer = yield* Api.json(
      {
        endpoint: `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
        method: "GET",
      },
      Schema.Struct({ permission: Schema.String }),
    ).pipe(
      Effect.map(({ permission }) =>
        ["admin", "maintain", "write"].includes(permission)
          ? ("write" as const)
          : ("no-write" as const),
      ),
      Effect.catchTag("GitHubHttpError", (error) =>
        temporary(error)
          ? Effect.fail(error)
          : Effect.succeed(
              error.status === 403 ? ("refused" as const) : ("unread" as const),
            ),
      ),
      Effect.catchIf(
        (error) => !temporary(error),
        () => Effect.succeed("unread" as const),
      ),
      Effect.provideService(GitHub, github),
    );

    answers.set(key, answer);

    return answer;
  });

  const ownersOf = Effect.fnUntraced(function* (repo: string, pull: Full) {
    const found =
      owners.get(pull) ??
      (yield* codeOwners(repo, pull.base, pull.files).pipe(
        Effect.provideService(GitHub, github),
      ));

    owners.set(pull, found);

    return found;
  });

  const trust: Trust = Effect.fnUntraced(function* (
    repo: string,
    pull: Full,
    said: Said,
  ) {
    const { author, authorAssociation } = said.by;

    if (author === null) return false;

    const lower = author.login.toLowerCase();

    if (
      lower === pull.viewer.toLowerCase() ||
      copilot.has(lower) ||
      added.has(lower)
    )
      return true;

    const permission = yield* permissionOf(repo, author.login);

    if (permission === "write") return true;

    if (
      permission === "no-write" ||
      isBot(author) ||
      lower === pull.author?.toLowerCase() ||
      newcomers.has(authorAssociation)
    )
      return false;

    if (authorAssociation === "OWNER" || authorAssociation === "COLLABORATOR")
      return true;

    if (permission === "unread") return false;

    return (
      (yield* ownersOf(repo, pull)).has(lower) ||
      asksForChanges(pull, lower, said)
    );
  });

  return trust;
});

/** The kinds of thing Shepherd notices on a pull request. */
export type EventKind =
  "check" | "review" | "thread" | "comment" | "conflict" | "feedback";

/** Something that came in on a pull request, before it's recorded. */
export interface Noticed {
  /** Stable across reads: `<repo>#<number>:<kind>:<id>`. */
  readonly key: string;
  readonly kind: EventKind;
  readonly title: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly trusted: boolean;
  readonly at: number;
  /** The comment that asks, which in a thread isn't the last reply: its words, and whether they're his own. */
  readonly asked?: {
    readonly author: string | null;
    readonly body: string;
    readonly url: string;
    readonly mine: boolean;
  };
  /** A thread no one but bots has spoken in, besides the viewer. */
  readonly botsOnly?: boolean;
  /** A review thread's file and line, in the pull request's head. */
  readonly path?: string;
  readonly line?: number;
}

/** A login as a review names who raised something: Copilot's several logins are one name. */
export const displayName = (login: string | null) =>
  login === null
    ? "Someone"
    : copilot.has(login.toLowerCase())
      ? "Copilot"
      : login;

const isKind = (text: string): text is EventKind =>
  text === "check" ||
  text === "review" ||
  text === "thread" ||
  text === "comment" ||
  text === "conflict" ||
  text === "feedback";

export const keyOf = (
  repo: string,
  number: number,
  kind: EventKind,
  id: string,
) => `${repo}#${number}:${kind}:${id}`;

/** What an event key says it is about: its kind and the rest of its id, or none for a key that isn't a noticed event's. */
export const partsOf = (key: string) => {
  const rest = key.slice(key.indexOf(":") + 1);
  const kind = rest.split(":")[0] ?? "";

  return key.includes(":") && isKind(kind)
    ? { kind, id: rest.slice(kind.length + 1) }
    : undefined;
};

/** A comment or body as one short line for an event's title. */
const line = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
};

const timeOf = (at: string | null, fallback: number) => {
  const parsed = at === null ? Number.NaN : Date.parse(at);

  return Number.isNaN(parsed) ? fallback : parsed;
};

/**
 * Copilot's review summary when it found nothing, such as "Needs a closer
 * look" with "No open issues": it posts one after every push, and what it
 * did find comes as review threads of their own, so the summary alone has
 * nothing to fix.
 */
export const emptyCopilotReview = (review: {
  readonly author: { readonly login: string } | null;
  readonly state: string;
  readonly body: string;
}) =>
  review.author !== null &&
  copilot.has(review.author.login.toLowerCase()) &&
  review.state !== "CHANGES_REQUESTED" &&
  /\bno open issues\b/i.test(review.body);

/** What a conflict with the base, or a stacked base moving, looks like as events, from any read. */
export const baseEvents = (
  repo: string,
  glance: Glance,
  now: number,
): ReadonlyArray<Noticed> => {
  const stacked =
    glance.defaultBranch !== null && glance.base !== glance.defaultBranch;

  if (glance.mergeable === "CONFLICTING")
    return [
      {
        key: keyOf(repo, glance.number, "conflict", glance.head),
        kind: "conflict",
        title: "Conflicts with its base branch",
        url: glance.url,
        author: null,
        trusted: true,
        at: now,
      },
    ];

  return stacked && glance.mergeState === "BEHIND"
    ? [
        {
          key: keyOf(repo, glance.number, "conflict", `behind:${glance.head}`),
          kind: "conflict",
          title: "The branch it stacks on moved",
          url: glance.url,
          author: null,
          trusted: true,
          at: now,
        },
      ]
    : [];
};

/**
 * What on a full read needs a look: each failed check on the head, each
 * review asking for changes or saying something, each unresolved thread
 * someone else spoke last in, each comment since Shepherd took the pull
 * request, and a conflict. Each has a key, so one seen before is skipped.
 */
export const eventsOf = Effect.fnUntraced(function* (
  repo: string,
  full: Full,
  since: number,
  trust: Trust,
  now: number,
) {
  const trusted = (said: Said) => trust(repo, full, said);

  const key = (kind: EventKind, id: string) =>
    keyOf(repo, full.number, kind, id);

  const checks = full.checksRun
    .filter((check) => failedStates.has(check.state))
    .map((check): Noticed => ({
      key: key("check", `${full.head}:${check.name}`),
      kind: "check",
      title: `${check.name} failed`,
      url: check.url,
      author: null,
      trusted: true,
      at: timeOf(check.at, now),
    }));

  const reviews = yield* Effect.forEach(
    full.reviews.filter(
      (review) =>
        review.author?.login !== full.viewer &&
        timeOf(review.submittedAt, 0) >= since &&
        !emptyCopilotReview(review) &&
        (review.state === "CHANGES_REQUESTED" ||
          (review.state === "COMMENTED" && review.body.trim() !== "")),
    ),
    Effect.fnUntraced(function* (review) {
      const author = review.author?.login ?? null;

      return {
        key: key("review", review.id),
        kind: "review",
        title: `${author ?? "Someone"} ${review.state === "CHANGES_REQUESTED" ? "asked for changes" : "reviewed"}: ${line(review.body) || "(no summary)"}`,
        url: review.url,
        author,
        trusted: yield* trusted({ kind: "review", by: review }),
        at: timeOf(review.submittedAt, now),
        asked: {
          author,
          body: review.body,
          url: review.url,
          mine: false,
        },
      } satisfies Noticed;
    }),
  );

  const threads = yield* Effect.forEach(
    full.threads.flatMap((thread) => {
      const last = thread.comments.nodes.at(-1);

      return thread.isResolved ||
        last === undefined ||
        last.author?.login === full.viewer
        ? []
        : [{ thread, last }];
    }),
    Effect.fnUntraced(function* ({ thread, last }) {
      const author = last.author?.login ?? null;

      // The thread's first comment by anyone else is what was asked
      const asked =
        thread.comments.nodes.find(
          (comment) => comment.author?.login !== full.viewer,
        ) ?? last;

      return {
        key: key("thread", `${thread.id}:${last.id}`),
        kind: "thread",
        title: `${thread.path}${thread.line === null ? "" : `:${thread.line}`}: ${line(last.body)}`,
        url: last.url,
        author,
        trusted: yield* trusted({ kind: "thread", by: last, thread }),
        botsOnly: thread.comments.nodes.every(
          (comment) =>
            comment.author?.login.toLowerCase() === full.viewer.toLowerCase() ||
            isBot(comment.author),
        ),
        at: timeOf(last.createdAt, now),
        asked: {
          author: asked.author?.login ?? null,
          body: asked.body,
          url: asked.url,
          mine: asked.author?.login === full.viewer,
        },
        path: thread.path,
        ...(thread.line !== null && { line: thread.line }),
      } satisfies Noticed;
    }),
  );

  const comments = yield* Effect.forEach(
    full.comments.filter((comment) => timeOf(comment.createdAt, 0) >= since),
    Effect.fnUntraced(function* (comment) {
      const author = comment.author?.login ?? null;

      return {
        key: key("comment", comment.id),
        kind: "comment",
        title: `${author ?? "Someone"}: ${line(comment.body)}`,
        url: comment.url,
        author,
        trusted: yield* trusted({ kind: "comment", by: comment }),
        at: timeOf(comment.createdAt, now),
        asked: {
          author,
          body: comment.body,
          url: comment.url,
          mine: author === full.viewer,
        },
      } satisfies Noticed;
    }),
  );

  return [
    ...checks,
    ...reviews,
    ...threads,
    ...comments,
    ...baseEvents(repo, full, now),
  ];
});

/** The events a read found that a fix hasn't taken up. */
export const untaken = (
  noticed: ReadonlyArray<Noticed>,
  takenUp: ReadonlyArray<string>,
): ReadonlyArray<Noticed> => {
  const taken = new Set(takenUp);

  return noticed.filter((event) => !taken.has(event.key));
};

/** What a fix is given to work on: the untaken events someone trusted raised, never the rest. */
export const forFix = (
  noticed: ReadonlyArray<Noticed>,
  takenUp: ReadonlyArray<string>,
): ReadonlyArray<Noticed> =>
  untaken(noticed, takenUp).filter((event) => event.trusted);
