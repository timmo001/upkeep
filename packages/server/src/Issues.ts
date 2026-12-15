/**
 * Open GitHub issues across tracked repositories, and handing one to the
 * general agent. Reads issues from GitHub's GraphQL search API using the
 * server's GitHub App token (falling back to `gh auth token` when no App is
 * configured), caches results briefly in memory, cross-references open
 * coordinator tasks so already-active issues show their task, and launches a
 * picked issue by creating a task and prompting the general agent.
 */
import { Auth } from "@timmo001/effect-gh";
import * as GhCli from "@timmo001/effect-gh/cli";
import { Api, type Domain } from "@upkeep/api";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { Chats } from "./Chat";
import { GitHubApp } from "./GitHubApp";
import { OpenCodes } from "./OpenCodes";
import { Store } from "./Store";

/** How long a fetched issue snapshot stays warm in memory unless refreshed. */
const cacheTtlMs = 2 * 60_000;

/** Max length of a single GitHub search query string (GitHub enforces 256 chars). */
const defaultMaxQueryLength = 250;

/** Max repositories placed in one search query so busy repos don't starve others. */
const defaultMaxReposPerQuery = 8;

/** Max characters kept for a created task's title. */
const maxTaskTitleLength = 140;

const searchPrefix = "is:issue is:open sort:updated-desc";

const searchGraphql = `
query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on Issue {
        number
        title
        url
        updatedAt
        repository {
          nameWithOwner
        }
        author {
          login
        }
        labels(first: 10) {
          nodes {
            name
            color
          }
        }
      }
    }
  }
}
`;

const GraphqlIssueNode = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  updatedAt: Schema.String,
  repository: Schema.Struct({
    nameWithOwner: Schema.String,
  }),
  author: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ login: Schema.String })),
  ),
  labels: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.optionalKey(
          Schema.NullOr(
            Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  name: Schema.String,
                  color: Schema.String,
                }),
              ),
            ),
          ),
        ),
      }),
    ),
  ),
});

const GraphqlResponse = Schema.Struct({
  data: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        search: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({
              nodes: Schema.optionalKey(
                Schema.NullOr(Schema.Array(Schema.Unknown)),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
  errors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ message: Schema.String })),
  ),
});

const decodeIssueNode = Schema.decodeUnknownOption(GraphqlIssueNode);

/** A fetched GitHub issue before open tasks are cross-referenced onto it. */
export type RawIssue = Omit<Api.TrackedIssue, "task">;

/** Canonical `owner/repo#number` reference for an issue. */
export const issueRefOf = (repo: string, number: number) => `${repo}#${number}`;

/** Build a clean task title for a launched issue, clipped to `maxTaskTitleLength`. */
export const taskTitleForIssue = (
  repo: string,
  number: number,
  title: string,
): string => {
  const full = `${repo}#${number}: ${title.trim()}`;

  return full.length <= maxTaskTitleLength
    ? full
    : `${full.slice(0, maxTaskTitleLength - 1)}…`;
};

/**
 * Chunk repositories into GitHub GraphQL search queries (`is:issue is:open
 * sort:updated-desc repo:a/b ...`) kept within `maxQueryLength` and
 * `maxReposPerQuery`. Repositories with different owners stay in separate
 * chunks so a high-volume organisation repository never crowds out personal
 * ones.
 */
export const buildSearchQueries = (
  repos: ReadonlyArray<string>,
  options?: {
    readonly maxQueryLength?: number;
    readonly maxReposPerQuery?: number;
  },
): ReadonlyArray<string> => {
  const maxLength = options?.maxQueryLength ?? defaultMaxQueryLength;
  const maxRepos = options?.maxReposPerQuery ?? defaultMaxReposPerQuery;

  const unique = [
    ...new Set(
      repos
        .values()
        .map((r) => r.trim())
        .filter((r) => r !== ""),
    ),
  ];

  if (unique.length === 0) return [];

  const byOwner = new Map<string, Array<string>>();

  for (const repo of unique) {
    const owner = (repo.split("/")[0] ?? "").toLowerCase();
    const list = byOwner.get(owner);

    if (list === undefined) byOwner.set(owner, [repo]);
    else list.push(repo);
  }

  const queries: Array<string> = [];

  for (const ownerRepos of byOwner.values()) {
    let current = searchPrefix;
    let count = 0;

    for (const repo of ownerRepos) {
      const part = ` repo:${repo}`;

      if (
        count > 0 &&
        (count >= maxRepos || current.length + part.length > maxLength)
      ) {
        queries.push(current);
        current = searchPrefix;
        count = 0;
      }

      current += part;
      count += 1;
    }

    if (count > 0) queries.push(current);
  }

  return queries;
};

/**
 * Narrow repositories by owner: `*` keeps every owner, a name keeps that
 * owner's, and none keeps the viewer's own (everything while the login isn't
 * known yet). Owners match ignoring case.
 */
export const reposOfOwner = (
  repos: ReadonlyArray<string>,
  owner: string | undefined,
  login: string,
): ReadonlyArray<string> => {
  const wanted = (owner?.trim() || login).toLowerCase();

  if (wanted === "*" || wanted === "") return repos;

  return repos.filter(
    (repo) => (repo.split("/")[0] ?? "").toLowerCase() === wanted,
  );
};

const githubIssueUrlPattern =
  /^https?:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+)\/issues\/(\d+)(?:[/?#].*)?$/i;

/** Whether a task link points to `repo#number`, as a short ref or full GitHub URL. */
export const matchesIssueLink = (
  link: Domain.TaskLink,
  repo: string,
  number: number,
): boolean => {
  if (link.kind !== "issue") return false;

  const trimmed = link.ref.trim();
  const shortRef = `${repo}#${number}`.toLowerCase();

  if (trimmed.toLowerCase() === shortRef) return true;

  const match = githubIssueUrlPattern.exec(trimmed);

  if (match === null) return false;

  const [, owner = "", name = "", rawNum = ""] = match;

  return (
    `${owner}/${name}`.toLowerCase() === repo.toLowerCase() &&
    Number(rawNum) === number
  );
};

/** Attach matching open coordinator tasks onto fetched issues. */
export const linkTasksToIssues = (
  issues: ReadonlyArray<RawIssue>,
  openTasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<Api.TrackedIssue> => {
  const orderedTasks = openTasks.toSorted((a, b) => b.updatedAt - a.updatedAt);

  return issues.map((issue) => {
    const matched = orderedTasks.find((task) =>
      task.links.some((link) =>
        matchesIssueLink(link, issue.repo, issue.number),
      ),
    );

    return {
      ...issue,
      task:
        matched === undefined
          ? null
          : { id: matched.id, state: matched.state, title: matched.title },
    };
  });
};

/** Build the concise prompt sent to the general agent when launching an issue. */
export const formatLaunchPrompt = (
  input: Api.IssueLaunchInput,
  task: Domain.Task,
): string => {
  const ref = issueRefOf(input.repo, input.number);
  const guidance = input.ask?.trim() ?? "";

  return [
    `Take on ${ref}: ${input.title}`,
    `URL: ${input.url}`,
    `Task: ${task.id}`,
    ...(guidance === "" ? [] : ["", `Guidance: ${guidance}`]),
    "",
    `Decide how many workers this needs and spawn normal attachable worker sessions with \`worker_start\` as needed, passing \`task: ${task.id}\` so each is linked to this task under your session. Keep the task record updated with its state, summary and linked pull requests as work progresses.`,
  ].join("\n");
};

interface CacheEntry {
  readonly fetchedAt: number;
  readonly issues: ReadonlyArray<RawIssue>;
}

export class Issues extends Context.Service<
  Issues,
  {
    /** Open GitHub issues across tracked repositories (or narrowed to `repo`), cross-referenced with open tasks. */
    readonly list: (options?: {
      readonly repo?: string;
      readonly owner?: string;
      readonly refresh?: boolean;
    }) => Effect.Effect<ReadonlyArray<Api.TrackedIssue>, Api.IssuesUnavailable>;
    /** The GitHub login the default owner filter uses, "" before it is known. */
    readonly viewer: Effect.Effect<{ readonly login: string }>;
    /** Create a task for an issue, prompt the general agent, and link its session. */
    readonly launch: (
      input: Api.IssueLaunchInput,
    ) => Effect.Effect<Api.IssueLaunched, Api.ChatUnavailable>;
  }
>()("@upkeep/server/Issues") {
  static readonly layer = Layer.effect(
    Issues,
    Effect.gen(function* () {
      const store = yield* Store;
      const githubApp = yield* GitHubApp;
      const chats = yield* Chats;
      const opencodes = yield* OpenCodes;
      const gh = yield* GhCli.Gh;

      const http = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest((request) =>
          request.pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.setHeaders({
              "User-Agent": "upkeep",
            }),
          ),
        ),
        HttpClient.filterStatusOk,
        HttpClient.retryTransient({
          schedule: Schedule.exponential("400 millis"),
          times: 2,
        }),
      );

      const cache = yield* Ref.make(new Map<string, CacheEntry>());

      /** Read a GitHub token from the App when configured, else fall back to `gh auth token`. */
      const readToken = Effect.fnUntraced(function* () {
        const fromApp = yield* githubApp
          .token()
          .pipe(Effect.orElseSucceed(() => Option.none<Domain.GitHubToken>()));

        if (Option.isSome(fromApp)) return fromApp.value.token;

        const fromGh = yield* Auth.Token.fromGhCli().pipe(
          Effect.provideService(GhCli.Gh, gh),
          Effect.map((redacted) => {
            const value = Redacted.value(redacted);

            return value === "" ? Option.none<string>() : Option.some(value);
          }),
          Effect.orElseSucceed(() => Option.none<string>()),
        );

        if (Option.isSome(fromGh)) return fromGh.value;

        return yield* new Api.IssuesUnavailable({
          message:
            "No GitHub token is available on the server: configure the GitHub App or sign in with `gh auth login`",
        });
      });

      const runSearchQuery = Effect.fnUntraced(function* (
        token: string,
        query: string,
      ) {
        const response = yield* HttpClientRequest.post(
          "https://api.github.com/graphql",
        ).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe({
            query: searchGraphql,
            variables: { q: query },
          }),
          http.execute,
          Effect.flatMap(HttpClientResponse.schemaBodyJson(GraphqlResponse)),
          Effect.mapError(
            (cause) =>
              new Api.IssuesUnavailable({
                message: `GitHub didn't answer: ${cause.message}`,
              }),
          ),
        );

        const firstError = response.errors?.[0];

        if (firstError !== undefined && response.data?.search == null) {
          return yield* new Api.IssuesUnavailable({
            message: `GitHub search failed: ${firstError.message}`,
          });
        }

        const nodes = response.data?.search?.nodes ?? [];

        return nodes.flatMap((raw): ReadonlyArray<RawIssue> => {
          const decoded = decodeIssueNode(raw);

          if (Option.isNone(decoded)) return [];

          const node = decoded.value;
          const updatedAt = Date.parse(node.updatedAt);

          const labels: ReadonlyArray<Api.TrackedIssueLabel> = (
            node.labels?.nodes ?? []
          ).flatMap((label) =>
            label === null ? [] : [{ name: label.name, color: label.color }],
          );

          return [
            {
              repo: node.repository.nameWithOwner,
              number: node.number,
              title: node.title,
              url: node.url,
              author: node.author?.login ?? null,
              labels,
              updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
            },
          ];
        });
      });

      const fetchIssues = Effect.fnUntraced(function* (
        targetRepos: ReadonlyArray<string>,
      ): Effect.fn.Return<ReadonlyArray<RawIssue>, Api.IssuesUnavailable> {
        const queries = buildSearchQueries(targetRepos);

        if (queries.length === 0) return [];

        const token = yield* readToken();

        const batches = yield* Effect.forEach(
          queries,
          (query) => runSearchQuery(token, query),
          { concurrency: 4 },
        );

        const byUrl = new Map<string, RawIssue>();

        for (const batch of batches) {
          for (const issue of batch) {
            if (!byUrl.has(issue.url)) byUrl.set(issue.url, issue);
          }
        }

        return [...byUrl.values()].toSorted(
          (a, b) => b.updatedAt - a.updatedAt,
        );
      });

      const list = Effect.fn("Issues.list")(function* (options?: {
        readonly repo?: string;
        readonly owner?: string;
        readonly refresh?: boolean;
      }) {
        const [tracked, openTasks] = yield* Effect.all(
          [
            store.repos().pipe(Effect.orDie),
            store.tasks(false).pipe(Effect.orDie),
          ],
          { concurrency: 2 },
        );

        const repoFilter = options?.repo?.trim() ?? "";
        const login = yield* store.viewerLogin().pipe(Effect.orDie);

        const targetRepos =
          repoFilter !== ""
            ? [repoFilter]
            : reposOfOwner(
                tracked.map((entry) => entry.repo),
                options?.owner,
                login,
              );

        if (targetRepos.length === 0) return [];

        const cacheKey = targetRepos.toSorted().join("\n");
        const now = yield* Clock.currentTimeMillis;
        const cached = (yield* Ref.get(cache)).get(cacheKey);

        const rawIssues =
          options?.refresh !== true &&
          cached !== undefined &&
          now - cached.fetchedAt < cacheTtlMs
            ? cached.issues
            : yield* fetchIssues(targetRepos).pipe(
                Effect.tap((issues) =>
                  Ref.update(cache, (map) =>
                    new Map(map).set(cacheKey, { fetchedAt: now, issues }),
                  ),
                ),
              );

        return linkTasksToIssues(rawIssues, openTasks);
      });

      const launch = Effect.fn("Issues.launch")(function* (
        input: Api.IssueLaunchInput,
      ) {
        const created = yield* store
          .addTask({
            title: taskTitleForIssue(input.repo, input.number, input.title),
            state: "working",
            summary: "Handed to the general agent",
            links: [
              { kind: "issue", ref: issueRefOf(input.repo, input.number) },
            ],
          })
          .pipe(Effect.orDie);

        const target = yield* chats.on(input.machine);

        const sessionId = yield* target
          .send({
            ...(input.session !== undefined && { session: input.session }),
            text: formatLaunchPrompt(input, created),
          })
          .pipe(
            Effect.onError(() =>
              store.removeTask(created.id).pipe(Effect.ignore),
            ),
          );

        const linked = yield* store
          .linkTask(created.id, {
            kind: "session",
            ref: sessionId,
            machine:
              input.machine === undefined || input.machine === opencodes.local
                ? null
                : input.machine,
          })
          .pipe(Effect.orElseSucceed(() => created));

        return { task: linked, sessionId };
      });

      return Issues.of({
        list,
        launch,
        viewer: store.viewerLogin().pipe(
          Effect.orDie,
          Effect.map((login) => ({ login })),
        ),
      });
    }),
  ).pipe(Layer.provide([FetchHttpClient.layer, GhCli.layer()]));
}
