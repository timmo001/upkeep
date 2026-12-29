/**
 * A push's commits as GitHub has them. A run's commits all carry its trailer,
 * so they're walked back from the head until one that isn't the run's, or to
 * the push's first commit when that's known.
 */
import {
  Api,
  GitHub,
  type GitHubError,
  isRateLimited,
} from "@timmo001/effect-gh";
import { Service as Upkeep } from "@upkeep/api/github/Service";
import { StepFailed } from "@upkeep/api/steps";
import type { Push } from "@upkeep/api/summary/Schema";
import { Effect, Option, Predicate, Schema } from "effect";
import * as Trailer from "../../checkouts/trailer.ts";
import {
  GitHubAccess,
  githubFailure,
  notGranted,
  tokenFailure,
} from "../../runtime/GitHub.ts";
import type { Change, Commit } from "./report.ts";

const Detail = Schema.Struct({
  sha: Schema.String,
  commit: Schema.Struct({ message: Schema.String }),
  parents: Schema.Array(Schema.Struct({ sha: Schema.String })),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        additions: Schema.Int,
        deletions: Schema.Int,
        patch: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const mostCommits = 100;

const toCommit = (detail: typeof Detail.Type): Commit => ({
  sha: detail.sha,
  subject: detail.commit.message.split("\n", 1)[0] ?? "",
  message: detail.commit.message,
  merge: detail.parents.length > 1,
  files: (detail.files ?? []).map((file) => ({
    path: file.filename,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch,
  })),
});

/** A commit GitHub no longer has, or a repository it no longer shows or won't let the App read; anything else fails the step. */
const gone = (error: GitHubError) =>
  Predicate.isTagged(error, "GitHubHttpError")
    ? error.status === 404 ||
      error.status === 422 ||
      (error.status === 403 && !isRateLimited(error))
    : Option.exists(tokenFailure(error), notGranted);

const readPush = Effect.fnUntraced(function* (
  push: Push,
  heads: ReadonlySet<string>,
) {
  const access = yield* GitHubAccess;
  const client = yield* access.client({ repo: push.repo, use: "read" });

  const commits: Array<Commit> = [];
  let base: string | undefined;
  let next: string | undefined = push.commit;

  while (next !== undefined && commits.length < mostCommits) {
    const detail: typeof Detail.Type | undefined = yield* Api.json(
      { endpoint: `repos/${push.repo}/commits/${next}`, method: "GET" },
      Detail,
    ).pipe(
      Effect.provideService(GitHub, client),
      Effect.catchIf(gone, () => Effect.succeed(undefined)),
      Effect.mapError((error) => githubFailure("daily-summary", error)),
    );

    if (detail === undefined) break;

    const own =
      detail.sha === push.commit ||
      (push.run === undefined
        ? push.first !== undefined
        : Trailer.runOf(detail.commit.message) === push.run &&
          // Another push's head is that push's, though the same run made both
          !heads.has(`${push.repo}@${detail.sha}`));

    if (!own) break;

    const merge = detail.parents.length > 1;

    commits.unshift(toCommit(detail));

    // A merge of the base brings others' work, so it isn't what the push sits on
    if (!merge) base = detail.parents[0]?.sha;
    // A session's single commit, and the first of a push, end the walk
    next =
      detail.sha === push.first ||
      (push.first === undefined && push.run === undefined)
        ? undefined
        : detail.parents[0]?.sha;
  }

  return { push, commits, base } satisfies Change;
});

const Pulls = Schema.Array(
  Schema.Struct({
    number: Schema.Int,
    base: Schema.Struct({
      ref: Schema.String,
      repo: Schema.Struct({ full_name: Schema.String }),
    }),
  }),
);

const Repository = Schema.Struct({ default_branch: Schema.String });

const merged =
  /^Merge (?:remote-tracking )?branch '(?:(?:origin|upstream)\/)?([^']+)'/;

/** What a push that brought nothing of its own brought up to date, and with what. */
const updateOf = Effect.fnUntraced(function* (change: Change) {
  const { push, commits } = change;
  const access = yield* GitHubAccess;
  const client = yield* access.client({ repo: push.repo, use: "read" });

  const read = <S extends Schema.Decoder<unknown>>(
    endpoint: string,
    schema: S,
  ) =>
    Api.json({ endpoint, method: "GET" }, schema).pipe(
      Effect.provideService(GitHub, client),
      Effect.catchIf(gone, () => Effect.succeed(undefined)),
      Effect.mapError((error) => githubFailure("daily-summary", error)),
    );

  const [pull] =
    (yield* read(`repos/${push.repo}/commits/${push.commit}/pulls`, Pulls)) ??
    [];

  if (pull !== undefined)
    return {
      name: `${pull.base.repo.full_name}#${pull.number}`,
      base: pull.base.ref,
    };

  const named = commits
    .map((commit) => merged.exec(commit.subject)?.[1])
    .find((base) => base !== undefined);

  return {
    name: push.branch ?? push.commit.slice(0, 7),
    base:
      named ??
      (yield* read(`repos/${push.repo}`, Repository))?.default_branch ??
      "its base",
  };
});

/** A push as it's listed: a merge of the base is never part of it, and one that only brought the base in says just that. */
const listed = Effect.fnUntraced(function* (change: Change) {
  const own = change.commits.filter((commit) => !commit.merge);

  const update =
    change.push.updated === true ||
    (own.length === 0 && change.commits.length > 0);

  if (!update) return { ...change, commits: own } satisfies Change;

  return {
    push: change.push,
    commits: [],
    update: yield* updateOf(change),
  } satisfies Change;
});

/** Only a webhook told of it, so nothing kept whose it was: the bot's credit on its commits is what says Upkeep made the push itself. */
const unrecorded = (push: Push) =>
  push.whose === undefined && push.line === undefined;

/** The pushes to list, each with its own commits. */
export const readChanges = Effect.fnUntraced(function* (
  pushes: ReadonlyArray<Push>,
) {
  const heads = new Set(pushes.map((push) => `${push.repo}@${push.commit}`));

  const changes = yield* Effect.forEach(
    pushes,
    (push) => readPush(push, heads),
    { concurrency: 4 },
  );

  if (!pushes.some(unrecorded))
    return yield* Effect.forEach(changes, listed, { concurrency: 4 });

  const github = yield* Upkeep;

  const bot = yield* github.coAuthor().pipe(
    Effect.mapError(
      (error) =>
        new StepFailed({
          step: "daily-summary",
          message: `The bot's name couldn't be read: ${error._tag}`,
          transient: true,
        }),
    ),
  );

  return yield* Effect.forEach(
    changes.filter(
      (change) =>
        !unrecorded(change.push) ||
        change.commits.some((commit) => Trailer.credited(commit.message, bot)),
    ),
    listed,
    { concurrency: 4 },
  );
});
