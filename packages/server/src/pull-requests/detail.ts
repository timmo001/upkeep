/**
 * Everything a pull request's or issue's page on the Pull requests sheet
 * shows, on the sheet or not, read from GitHub as the user: its header,
 * description, conversation, open review threads with the code they're on,
 * checks with the end of each failed run's log, the files it changes and, for
 * a pull request, its diff and the semantic diff of each changed file
 * sem-jiff reads.
 */
import type { GitHub, GitHubError } from "@timmo001/effect-gh";
import { capPatch } from "@upkeep/api/held/patch";
import { RepoSlug } from "@upkeep/api/ids";
import {
  detailDiffBytes,
  type MergeMethod,
  type PullRequestDetail,
} from "@upkeep/api/pull-requests";
import { Effect, Option, Schema } from "effect";
import { Author } from "./graphql.ts";
import { readable, semanticFiles } from "./semantic-files.ts";

type Client = GitHub["Service"];

/** How many failed checks have their log read. */
export const maxLogs = 3;

/** How many lines of each failed check's log are kept. */
export const logLines = 40;

/** The most files one read gives a semantic diff. */
export const maxSemanticFiles = 40;

const Comment = Schema.Struct({
  author: Author,
  body: Schema.String,
  createdAt: Schema.String,
});

const Nodes = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ nodes: Schema.Array(Schema.NullOr(node)) });

const Check = Schema.Struct({
  __typename: Schema.String,
  name: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  detailsUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  databaseId: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  context: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  targetUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const Read = Schema.Struct({
  resource: Schema.NullOr(
    Schema.Struct({
      __typename: Schema.String,
      url: Schema.String,
      number: Schema.Int,
      title: Schema.String,
      createdAt: Schema.String,
      author: Author,
      state: Schema.String,
      body: Schema.String,
      isDraft: Schema.optionalKey(Schema.Boolean),
      headRefName: Schema.optionalKey(Schema.String),
      baseRefName: Schema.optionalKey(Schema.String),
      mergeable: Schema.optionalKey(Schema.String),
      mergeStateStatus: Schema.optionalKey(Schema.String),
      authorAssociation: Schema.optionalKey(Schema.String),
      repository: Schema.Struct({
        nameWithOwner: Schema.String,
        squashMergeAllowed: Schema.Boolean,
        mergeCommitAllowed: Schema.Boolean,
        rebaseMergeAllowed: Schema.Boolean,
      }),
      additions: Schema.optionalKey(Schema.Int),
      deletions: Schema.optionalKey(Schema.Int),
      changedFiles: Schema.optionalKey(Schema.Int),
      baseRefOid: Schema.optionalKey(Schema.String),
      headRefOid: Schema.optionalKey(Schema.String),
      comments: Nodes(Comment),
      reviewRequests: Schema.optionalKey(
        Nodes(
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
      latestReviews: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            author: Author,
            state: Schema.String,
            body: Schema.String,
            submittedAt: Schema.NullOr(Schema.String),
          }),
        ),
      ),
      reviewThreads: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            isResolved: Schema.Boolean,
            isOutdated: Schema.Boolean,
            path: Schema.String,
            line: Schema.NullOr(Schema.Int),
            comments: Nodes(
              Schema.Struct({
                ...Comment.fields,
                diffHunk: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        ),
      ),
      files: Schema.optionalKey(
        Schema.NullOr(
          Nodes(
            Schema.Struct({
              path: Schema.String,
              additions: Schema.Int,
              deletions: Schema.Int,
            }),
          ),
        ),
      ),
      commits: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            commit: Schema.Struct({
              statusCheckRollup: Schema.NullOr(
                Schema.Struct({ contexts: Nodes(Check) }),
              ),
            }),
          }),
        ),
      ),
      closingIssuesReferences: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            url: Schema.String,
            title: Schema.String,
            state: Schema.String,
          }),
        ),
      ),
    }),
  ),
});

const author = "author { __typename login avatarUrl(size: 40) }";

const repository =
  "repository { nameWithOwner squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }";

export const readDocument = `
query ($url: URI!) {
  resource(url: $url) {
    __typename
    ... on Issue {
      url number title createdAt ${author}
      state body ${repository}
      comments(last: 50) { nodes { ${author} body createdAt } }
    }
    ... on PullRequest {
      url number title createdAt ${author}
      state body isDraft headRefName baseRefName mergeable mergeStateStatus
      additions deletions changedFiles baseRefOid headRefOid authorAssociation
      ${repository}
      comments(last: 50) { nodes { ${author} body createdAt } }
      reviewRequests(first: 20) {
        nodes { requestedReviewer { ... on User { login } ... on Team { combinedSlug } } }
      }
      latestReviews(first: 20) { nodes { ${author} state body submittedAt } }
      reviewThreads(first: 50) {
        nodes {
          isResolved isOutdated path line
          comments(first: 20) { nodes { ${author} body createdAt diffHunk } }
        }
      }
      files(first: 100) { nodes { path additions deletions } }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl databaseId }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
      closingIssuesReferences(first: 10) { nodes { url title state } }
    }
  }
}
`;

/** A check's end, as the page groups them. */
export const stateOf = (check: typeof Check.Type) => {
  const end = check.conclusion ?? check.state ?? null;

  if (end === "SUCCESS") return "passed" as const;

  if (end === "SKIPPED" || end === "NEUTRAL" || end === "STALE")
    return "skipped" as const;

  if (
    end === "FAILURE" ||
    end === "ERROR" ||
    end === "TIMED_OUT" ||
    end === "CANCELLED" ||
    end === "ACTION_REQUIRED" ||
    end === "STARTUP_FAILURE"
  )
    return "failed" as const;

  return "pending" as const;
};

/** A comment as the page shows it, without hidden markup. */
const commentOf = (comment: typeof Comment.Type) => ({
  author: comment.author?.login ?? null,
  avatar: comment.author?.avatarUrl ?? null,
  bot: comment.author?.__typename === "Bot",
  body: comment.body.replaceAll(/<!--[\s\S]*?-->/g, "").trim(),
  at: Date.parse(comment.createdAt),
});

/** A job's log as text: the last lines of it, without each line's time. */
export const tailOf = (log: string) =>
  log
    .trimEnd()
    .split("\n")
    .slice(-logLines)
    .map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, ""))
    .join("\n");

/** A failed check's log, which for GitHub Actions is its check run's job. Null when it can't be read. */
const logOf = (client: Client, repo: string, job: number) =>
  client
    .send({
      method: "GET",
      endpoint: `repos/${repo}/actions/jobs/${job}/logs`,
    })
    .pipe(
      Effect.map((response) => tailOf(response.text)),
      Effect.orElseSucceed(() => null),
    );

/** A file's two sides in a unified diff, and whether it was added or deleted. */
export const changedFilesOf = (patch: string) =>
  patch.split(/^(?=diff --git )/m).flatMap((part) => {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);

    if (header?.[1] === undefined || header[2] === undefined) return [];

    return [
      {
        oldPath: /^rename from (.+)$/m.exec(part)?.[1] ?? header[1],
        path: /^rename to (.+)$/m.exec(part)?.[1] ?? header[2],
        // Only a file on both sides, whose diff the page shows, is compared
        bothSides:
          !/^(?:new file mode|deleted file mode|# Upkeep kept none)/m.test(
            part,
          ),
      },
    ];
  });

const Compare = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
});

/**
 * The semantic diff of a pull request's changed files, against the commit its
 * diff is taken from: where its branch left the base. None when the commits
 * can't be read.
 */
const semanticOfPull = Effect.fn("PullRequests.semanticFiles")(function* (
  client: Client,
  repo: string,
  patch: string,
  base: string | undefined,
  head: string | undefined,
) {
  if (base === undefined || head === undefined) return [];

  const files = readable(changedFilesOf(patch), maxSemanticFiles);

  if (files.length === 0) return [];

  const compare = yield* client
    .rest(
      { method: "GET", endpoint: `repos/${repo}/compare/${base}...${head}` },
      Compare,
    )
    .pipe(Effect.option);

  if (Option.isNone(compare)) return [];

  return yield* semanticFiles(
    client,
    repo,
    files,
    compare.value.merge_base_commit.sha,
    head,
  );
});

/** An item's detail as it was read, with the state of the item it was read for. */
export interface CachedDetail {
  readonly fingerprint: string;
  readonly detail: PullRequestDetail;
}

/** A page's repository and number, from its URL. */
export const locate = (url: string) => {
  const [, repo, kind, number] =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)$/.exec(url) ??
    [];

  return repo === undefined || kind === undefined || number === undefined
    ? undefined
    : { repo, kind, number: Number(number) };
};

/** Why a page can't be read as an item. */
export class NotReadable extends Schema.TaggedError<NotReadable>()(
  "NotReadable",
  { url: Schema.String },
) {
  override get message() {
    return `${this.url} isn't there to read`;
  }
}

/**
 * Reads one item's detail from GitHub, or null when it isn't there to read.
 * `at` and `fingerprint` are the moment and the state of the item it's read
 * for, which the caller keeps it by.
 */
export const readDetail = Effect.fn("PullRequests.readDetail")(function* (
  client: Client,
  input: {
    readonly url: string;
    readonly fingerprint: string;
    readonly at: number;
  },
): Effect.fn.Return<PullRequestDetail | null, GitHubError> {
  const asked = locate(input.url);

  if (asked === undefined) return null;

  const resourceAt = (url: string) =>
    client
      .graphql(readDocument, { url }, Read)
      .pipe(Effect.map((read) => read.resource));

  let resource = yield* resourceAt(input.url);

  if (resource === null) return null;

  let page = locate(resource.url);

  // GitHub reads a pull request asked for as `/issues/N` as an issue, whatever
  // `__typename` says, and only its own address gives the pull request away
  if (page !== undefined && page.kind !== asked.kind) {
    resource = yield* resourceAt(resource.url);

    if (resource === null) return null;

    page = locate(resource.url);
  }

  if (page === undefined) return null;

  const contexts = (resource.commits?.nodes ?? []).flatMap(
    (node) => node?.commit.statusCheckRollup?.contexts.nodes ?? [],
  );

  const checks = contexts.flatMap((check) =>
    check === null
      ? []
      : [
          {
            name: check.name ?? check.context ?? "A check",
            state: stateOf(check),
            url: check.detailsUrl ?? check.targetUrl ?? null,
            job: check.databaseId ?? null,
          },
        ],
  );

  const failedJobs = [
    ...new Set(
      checks.flatMap((check) =>
        check.state === "failed" && check.job !== null ? [check.job] : [],
      ),
    ),
  ].slice(0, maxLogs);

  const logs = new Map(
    yield* Effect.forEach(
      failedJobs,
      (job) =>
        logOf(client, page.repo, job).pipe(
          Effect.map((log) => [job, log] as const),
        ),
      { concurrency: 3 },
    ),
  );

  // GitHub refuses the diff of a very large pull request, and the page then
  // shows its files without it
  const diff =
    page.kind === "pull"
      ? yield* client
          .send({
            method: "GET",
            endpoint: `repos/${page.repo}/pulls/${page.number}`,
            headers: { accept: "application/vnd.github.diff" },
          })
          .pipe(
            Effect.map(
              (response) => capPatch(response.text, detailDiffBytes).patch,
            ),
            Effect.orElseSucceed(() => null),
          )
      : null;

  const semantic =
    diff === null
      ? []
      : yield* semanticOfPull(
          client,
          page.repo,
          diff,
          resource.baseRefOid,
          resource.headRefOid,
        );

  const mergeMethods: Array<MergeMethod> = [
    ...(resource.repository.squashMergeAllowed ? ["squash" as const] : []),
    ...(resource.repository.mergeCommitAllowed ? ["merge" as const] : []),
    ...(resource.repository.rebaseMergeAllowed ? ["rebase" as const] : []),
  ];

  return {
    url: input.url,
    header: {
      url: resource.url,
      kind: page.kind === "pull" ? "pull" : "issue",
      repo: RepoSlug.make(page.repo),
      number: resource.number,
      title: resource.title,
      author: resource.author?.login ?? null,
      avatar: resource.author?.avatarUrl ?? null,
      createdAt: Date.parse(resource.createdAt),
    },
    fingerprint: input.fingerprint,
    at: input.at,
    state: resource.state,
    body: resource.body.replaceAll(/<!--[\s\S]*?-->/g, "").trim(),
    head: resource.headRefName ?? null,
    base: resource.baseRefName ?? null,
    headSha: resource.headRefOid ?? null,
    draft: resource.isDraft ?? false,
    mergeable: resource.mergeable ?? null,
    mergeState: resource.mergeStateStatus ?? null,
    mergeMethods,
    authorAssociation: resource.authorAssociation ?? null,
    additions: resource.additions ?? null,
    deletions: resource.deletions ?? null,
    changedFiles: resource.changedFiles ?? null,
    reviewers: (resource.reviewRequests?.nodes ?? []).flatMap((node) => {
      const reviewer = node?.requestedReviewer;

      return reviewer?.login ?? reviewer?.combinedSlug ?? [];
    }),
    reviews: (resource.latestReviews?.nodes ?? []).flatMap((review) =>
      review === null
        ? []
        : [
            {
              ...commentOf({
                author: review.author,
                body: review.body,
                // A pending review has no time yet
                createdAt: review.submittedAt ?? new Date(0).toISOString(),
              }),
              state: review.state,
            },
          ],
    ),
    comments: resource.comments.nodes.flatMap((comment) =>
      comment === null ? [] : [commentOf(comment)],
    ),
    threads: (resource.reviewThreads?.nodes ?? []).flatMap((thread) =>
      thread === null || thread.isResolved
        ? []
        : [
            {
              path: thread.path,
              line: thread.line,
              outdated: thread.isOutdated,
              hunk: thread.comments.nodes[0]?.diffHunk ?? null,
              comments: thread.comments.nodes.flatMap((comment) =>
                comment === null ? [] : [commentOf(comment)],
              ),
            },
          ],
    ),
    checks: checks.map((check) => ({
      name: check.name,
      state: check.state,
      url: check.url,
      log:
        check.state === "failed" && check.job !== null
          ? (logs.get(check.job) ?? null)
          : null,
    })),
    files: (resource.files?.nodes ?? []).flatMap((file) =>
      file === null ? [] : [file],
    ),
    diff,
    semantic,
    closes: (resource.closingIssuesReferences?.nodes ?? []).flatMap((issue) =>
      issue === null ? [] : [issue],
    ),
  };
});
