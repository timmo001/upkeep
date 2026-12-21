/**
 * Attention's search of GitHub with his own token: the open pull requests and
 * issues in a set of repositories and owners that involve him, as hits for
 * the service to place and keep. Archived repositories are left out, since
 * nothing can be done on them. App tokens can't see what's assigned to him,
 * so this is the one place his token is used. Repositories and owners are
 * batched into as few queries as GitHub's 256-character query limit allows.
 */
import { GitHubUnavailable } from "@upkeep/api/github/Schema";
import { Instant, RepoSlug } from "@upkeep/api/ids";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import { layer as userGitHub, UserGitHub } from "./UserGitHub.ts";
import { layerEnv as userTokenFromEnv } from "./UserToken.ts";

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
    /** Whether the user's token is there, so the sweep that searches with it is worth starting. */
    readonly available: Effect.Effect<boolean>;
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

export const layerWith = Layer.effect(
  AttentionSearch,
  Effect.gen(function* () {
    const user = yield* UserGitHub;

    const involving = Effect.fn("AttentionSearch.involving")(function* (
      scope: Scope,
    ) {
      const me = yield* user.login;

      const qualifiers = [
        ...scope.repos.map((repo) => `repo:${repo}`),
        ...scope.owners.map((owner) => `user:${owner}`),
      ];

      return yield* user.use((github) => {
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
            reviewRequested:
              reviewRequested || before?.reviewRequested === true,
          });
        };

        return Effect.gen(function* () {
          for (const query of batches(
            `is:open archived:false involves:${me}`,
            qualifiers,
          ))
            for (const item of yield* fetch(query)) note(item, false);

          for (const query of batches(
            `is:open is:pr archived:false review-requested:${me}`,
            qualifiers,
          ))
            for (const item of yield* fetch(query)) note(item, true);

          return [...found.values()];
        });
      });
    });

    return AttentionSearch.of({ available: user.available, involving });
  }),
);

/** Search as the environment's token only, which is how the tests and the other packages' harnesses run it. */
export const layer = layerWith.pipe(
  Layer.provide(userGitHub),
  Layer.provide(userTokenFromEnv),
);
