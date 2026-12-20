/**
 * Attention's search of GitHub with his own token: the open pull requests and
 * issues in a set of repositories and owners that involve him, as hits for
 * the service to place and keep. App tokens can't see what's assigned to him,
 * so this is the one place his token is used. Repositories and owners are
 * batched into as few queries as GitHub's 256-character query limit allows.
 */
import { GitHubUnavailable } from "@upkeep/api/github/Schema";
import { Instant, RepoSlug } from "@upkeep/api/ids";
import {
  Context,
  Effect,
  Layer,
  Option,
  type Redacted,
  Ref,
  Schema,
  Stream,
} from "effect";
import { type ClientFactory, clientFactory, unavailable } from "./Api.ts";
import { GitHubConfig } from "./config.ts";

export interface Hit {
  readonly repo: RepoSlug;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
  readonly updatedAt: Instant;
  readonly isPullRequest: boolean;
  readonly labels: ReadonlyArray<string>;
  readonly authored: boolean;
  readonly assigned: boolean;
  readonly reviewRequested: boolean;
}

/** Where to look: whole repositories, and owners (every repository of an owner glob such as `home-assistant/*`). */
export interface Scope {
  readonly repos: ReadonlyArray<string>;
  readonly owners: ReadonlyArray<string>;
}

export class AttentionSearch extends Context.Service<
  AttentionSearch,
  {
    readonly involving: (
      scope: Scope,
    ) => Effect.Effect<ReadonlyArray<Hit>, GitHubUnavailable>;
  }
>()("@upkeep/server/github/AttentionSearch") {}

const maxQuery = 256;
const maxPages = 5;

const Login = Schema.Struct({ login: Schema.String });

const Result = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  html_url: Schema.NonEmptyString,
  updated_at: Instant,
  pull_request: Schema.optionalKey(Schema.Unknown),
  user: Schema.NullOr(Login),
  assignees: Schema.optionalKey(Schema.Array(Login)),
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  repository_url: Schema.String,
});

const Page = Schema.Struct({ items: Schema.Array(Result) });

/** Splits qualifiers into queries that each fit GitHub's length limit with `base`. */
export const batches = (
  base: string,
  qualifiers: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const queries: Array<string> = [];
  let current = base;

  for (const qualifier of qualifiers) {
    if (current !== base && current.length + 1 + qualifier.length > maxQuery) {
      queries.push(current);
      current = base;
    }

    current = `${current} ${qualifier}`;
  }

  if (current !== base) queries.push(current);

  return queries;
};

export const layer = Layer.effect(
  AttentionSearch,
  Effect.gen(function* () {
    const config = yield* GitHubConfig;
    const clientFor: ClientFactory = yield* clientFactory;
    const login = yield* Ref.make<string | undefined>(undefined);

    const lookup = Effect.fn("AttentionSearch.lookup")(function* (
      scope: Scope,
      token: Redacted.Redacted,
    ) {
      const github = yield* clientFor(token);

      const me =
        (yield* Ref.get(login)) ??
        (yield* github
          .rest({ method: "GET", endpoint: "user" }, Login)
          .pipe(Effect.map((user) => user.login)));

      yield* Ref.set(login, me);

      const qualifiers = [
        ...scope.repos.map((repo) => `repo:${repo}`),
        ...scope.owners.map((owner) => `user:${owner}`),
      ];

      const fetch = (query: string) =>
        github
          .restPages(
            {
              method: "GET",
              endpoint: "search/issues",
              query: {
                q: query,
                per_page: 100,
                sort: "updated",
                order: "desc",
              },
            },
            Page,
          )
          .pipe(
            Stream.take(maxPages),
            Stream.flatMap((page) => Stream.fromIterable(page.items)),
            Stream.runCollect,
          );

      const found = new Map<string, Hit>();

      const note = (
        item: (typeof Result)["Type"],
        reviewRequested: boolean,
      ) => {
        const slug = item.repository_url.replace(/^.*\/repos\//, "");
        const repo = RepoSlug.make(slug);
        const before = found.get(item.html_url);

        found.set(item.html_url, {
          repo,
          number: item.number,
          title: item.title,
          url: item.html_url,
          state: item.state,
          updatedAt: item.updated_at,
          isPullRequest: item.pull_request !== undefined,
          labels: item.labels.map((label) => label.name),
          authored: item.user?.login === me || before?.authored === true,
          assigned:
            item.assignees?.some((assignee) => assignee.login === me) ===
              true || before?.assigned === true,
          reviewRequested: reviewRequested || before?.reviewRequested === true,
        });
      };

      yield* Effect.gen(function* () {
        for (const query of batches(`is:open involves:${me}`, qualifiers))
          for (const item of yield* fetch(query)) note(item, false);

        for (const query of batches(
          `is:open is:pr review-requested:${me}`,
          qualifiers,
        ))
          for (const item of yield* fetch(query)) note(item, true);
      });

      return [...found.values()];
    });

    const involving = (scope: Scope) =>
      Option.match(config.userToken, {
        onNone: () =>
          Effect.fail(
            new GitHubUnavailable({
              message: "The user's GitHub token isn't configured",
            }),
          ),
        onSome: (token) => lookup(scope, token).pipe(Effect.catch(unavailable)),
      });

    return AttentionSearch.of({ involving });
  }),
);
