/**
 * Read everything an Attention item's page shows, for the dashboard: its
 * description, conversation, open review threads with the code they're on,
 * checks with the end of each failed run's log, the files it changes and,
 * for a small pull request, its diff. A worker reads it on demand, as the
 * `attention-detail` command, and sends it to the server, which keeps it
 * until the item changes.
 */
import { Api, Graphql, PullRequest } from "@timmo001/effect-gh";
import { Domain } from "@upkeep/api";
import { Clock, Effect, Option, Schema } from "effect";
import { reason } from "../Failure";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as SemanticDiff from "../SemanticDiff";
import { logTail } from "./launch";

/** How many failed runs have their log read. */
const maxLogs = 3;

const Author = Schema.NullOr(
  Schema.Struct({
    __typename: Schema.String,
    login: Schema.String,
    avatarUrl: Schema.optionalKey(Schema.String),
  }),
);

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
  checkSuite: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        workflowRun: Schema.NullOr(Schema.Struct({ databaseId: Schema.Int })),
      }),
    ),
  ),
  context: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  targetUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const Read = Schema.Struct({
  resource: Schema.NullOr(
    Schema.Struct({
      body: Schema.optionalKey(Schema.String),
      headRefName: Schema.optionalKey(Schema.String),
      baseRefName: Schema.optionalKey(Schema.String),
      mergeable: Schema.optionalKey(Schema.String),
      authorAssociation: Schema.optionalKey(Schema.String),
      repository: Schema.optionalKey(
        Schema.Struct({
          squashMergeAllowed: Schema.Boolean,
          mergeCommitAllowed: Schema.Boolean,
          rebaseMergeAllowed: Schema.Boolean,
        }),
      ),
      additions: Schema.optionalKey(Schema.Int),
      deletions: Schema.optionalKey(Schema.Int),
      changedFiles: Schema.optionalKey(Schema.Int),
      baseRefOid: Schema.optionalKey(Schema.String),
      headRefOid: Schema.optionalKey(Schema.String),
      comments: Schema.optionalKey(Nodes(Comment)),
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

const readDocument = `
query ($url: URI!) {
  resource(url: $url) {
    ... on Issue {
      body
      comments(last: 50) { nodes { ${author} body createdAt } }
    }
    ... on PullRequest {
      body headRefName baseRefName mergeable additions deletions changedFiles
      baseRefOid headRefOid authorAssociation
      repository { squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }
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
                  ... on CheckRun {
                    name status conclusion detailsUrl
                    checkSuite { workflowRun { databaseId } }
                  }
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
const stateOf = (check: typeof Check.Type) => {
  const end = check.conclusion ?? check.state ?? null;

  if (end === "SUCCESS") return "passed" as const;

  if (end === "SKIPPED" || end === "NEUTRAL" || end === "STALE") {
    return "skipped" as const;
  }

  if (
    end === "FAILURE" ||
    end === "ERROR" ||
    end === "TIMED_OUT" ||
    end === "CANCELLED" ||
    end === "ACTION_REQUIRED" ||
    end === "STARTUP_FAILURE"
  ) {
    return "failed" as const;
  }

  return "pending" as const;
};

/** The most files one read gives a semantic diff. */
const maxSemanticFiles = 40;

/** A file's two sides in a unified diff, and whether it was added or deleted. */
const changedFilesOf = (patch: string) =>
  patch.split(/^(?=diff --git )/m).flatMap((part) => {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);

    if (header?.[1] === undefined || header[2] === undefined) return [];

    return [
      {
        oldPath: /^rename from (.+)$/m.exec(part)?.[1] ?? header[1],
        path: /^rename to (.+)$/m.exec(part)?.[1] ?? header[2],
        // Only a file on both sides has something to compare
        bothSides:
          !/^new file mode/m.test(part) && !/^deleted file mode/m.test(part),
      },
    ];
  });

const Compare = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
});

/** A file's text at a commit, or undefined when it can't be read. */
const textAt = (repo: string, path: string, ref: string) =>
  Api.text({
    endpoint: `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
    method: "GET",
    query: { ref },
    headers: { accept: "application/vnd.github.raw" },
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * sem-jiff's semantic diff of each changed file it reads, against the commit
 * the pull request's diff is taken from: where its branch left the base.
 * None when the commits can't be read; a file that fails is left out.
 */
const semanticFiles = Effect.fnUntraced(function* (
  repo: string,
  patch: string,
  base: string | undefined,
  head: string | undefined,
) {
  if (base === undefined || head === undefined) return [];

  const files = changedFilesOf(patch)
    .filter((file) => file.bothSides && SemanticDiff.reads(file.path))
    .slice(0, maxSemanticFiles);

  if (files.length === 0) return [];

  const compare = yield* Api.json(
    { endpoint: `repos/${repo}/compare/${base}...${head}`, method: "GET" },
    Compare,
  ).pipe(Effect.option);

  if (Option.isNone(compare)) return [];

  const from = compare.value.merge_base_commit.sha;

  const read = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* (file) {
      const oldText = yield* textAt(repo, file.oldPath, from);
      const newText = yield* textAt(repo, file.path, head);

      if (oldText === undefined || newText === undefined) return [];

      const semantic = yield* SemanticDiff.semanticOf(
        file.path,
        oldText,
        newText,
      );

      return semantic === undefined
        ? []
        : [
            {
              ...semantic,
              path: file.path,
              oldPath: file.oldPath,
              oldText,
              newText,
            },
          ];
    }),
    { concurrency: 4 },
  );

  return read.flat();
});

/** A comment as the page shows it, without hidden markup. */
const commentOf = (comment: typeof Comment.Type) => ({
  author: comment.author?.login ?? null,
  avatar: comment.author?.avatarUrl ?? null,
  bot: comment.author?.__typename === "Bot",
  body: comment.body.replaceAll(/<!--[\s\S]*?-->/g, "").trim(),
  at: Date.parse(comment.createdAt),
});

/** Read an item's page and send it to the server. */
export const attentionDetail = Effect.fnUntraced(function* (
  command: Extract<Domain.Command, { readonly kind: "attention-detail" }>,
) {
  const reporter = yield* Reporter;

  const { resource } = yield* Graphql.query(
    readDocument,
    { url: command.url },
    Read,
  );

  if (resource === null) {
    yield* summary(`${command.url} isn't there to read`);

    return;
  }

  const [, repo = "", kind = "", number = ""] =
    /github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)/.exec(command.url) ?? [];

  const contexts = (resource.commits?.nodes ?? []).flatMap(
    (node) => node?.commit.statusCheckRollup?.contexts.nodes ?? [],
  );

  const checks = contexts.flatMap((check) =>
    check === null
      ? []
      : [
          {
            check,
            name: check.name ?? check.context ?? "A check",
            state: stateOf(check),
            url: check.detailsUrl ?? check.targetUrl ?? null,
            run: check.checkSuite?.workflowRun?.databaseId ?? null,
          },
        ],
  );

  // The end of each failed run's log, read once per run however many of
  // its checks failed
  const failedRuns = [
    ...new Set(
      checks.flatMap((check) =>
        check.state === "failed" && check.run !== null ? [check.run] : [],
      ),
    ),
  ].slice(0, maxLogs);

  const logs = new Map(
    yield* Effect.forEach(failedRuns, (id) =>
      logTail(repo, id).pipe(Effect.map((log) => [id, log] as const)),
    ),
  );

  const changed = (resource.additions ?? 0) + (resource.deletions ?? 0);

  // Only a small pull request's diff, which the page can show in place
  const diff =
    kind === "pull" && changed <= Domain.detailDiffLines
      ? yield* PullRequest.diff(Number(number), { repository: repo }).pipe(
          Effect.catchCause((cause) =>
            RunLog.warn(
              `Couldn't read ${command.url}'s diff: ${reason(cause)}`,
            ).pipe(Effect.as(null)),
          ),
        )
      : null;

  const semantic =
    diff === null
      ? []
      : yield* semanticFiles(
          repo,
          diff,
          resource.baseRefOid,
          resource.headRefOid,
        );

  const detail: Domain.AttentionDetail = {
    url: command.url,
    fingerprint: command.fingerprint,
    at: yield* Clock.currentTimeMillis,
    body: (resource.body ?? "").replaceAll(/<!--[\s\S]*?-->/g, "").trim(),
    head: resource.headRefName ?? null,
    base: resource.baseRefName ?? null,
    mergeable: resource.mergeable ?? null,
    ...(resource.repository !== undefined && {
      mergeMethods: [
        ...(resource.repository.squashMergeAllowed ? ["squash" as const] : []),
        ...(resource.repository.mergeCommitAllowed ? ["merge" as const] : []),
        ...(resource.repository.rebaseMergeAllowed ? ["rebase" as const] : []),
      ],
    }),
    ...(resource.authorAssociation !== undefined && {
      authorAssociation: resource.authorAssociation,
    }),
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
    comments: (resource.comments?.nodes ?? []).flatMap((comment) =>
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
        check.state === "failed" && check.run !== null
          ? (logs.get(check.run) ?? null)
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

  yield* reporter.attentionDetail(detail);
  yield* summary(
    `Read ${command.url}${diff === null ? "" : ", with its diff"}${
      semantic.length === 0 ? "" : ` and ${semantic.length} semantic`
    } for its page`,
  );
});
