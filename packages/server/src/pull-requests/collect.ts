/**
 * Reading GitHub for the Pull requests sheet, as the user: the searches that
 * bring items in, their notifications, who each pull request's review is
 * asked of and the integrations the user maintains. A search or read that
 * fails leaves what it would have found unknown, not gone: the collection
 * says it is incomplete and the sheet keeps what it held.
 */
import type { GitHub } from "@timmo001/effect-gh";
import { RepoSlug } from "@upkeep/api/ids";
import type { OpenItem, PullRequestSettings } from "@upkeep/api/pull-requests";
import { Effect, Schema } from "effect";
import {
  labelSearches,
  notificationSignals,
  onSite,
  ownedIn,
  pageOf,
  priorityOf,
  read,
  repoSearches,
  requestFor,
  time,
  type Read,
} from "./classify.ts";
import {
  Page,
  type Node,
  decodeNode,
  openDocument,
  OpenPage,
  Resources,
  resourcesDocument,
  pageSize,
  reviewRequestFields,
  ReviewRequests,
  searchDocument,
  Teams,
  teamsDocument,
  Thread,
} from "./graphql.ts";

type Client = GitHub["Service"];

const day = 86_400_000;

/** The most items one search reads, so a busy repository's backlog can't run away. */
const maxPerSearch = 200;

/** How many pull requests one query reads the review requests of. */
const requestsPerQuery = 25;

/** The teams the user is in, by `org/slug` in lower case. */
export const teamsOf = (client: Client, login: string) =>
  client
    .graphql(teamsDocument, { login }, Teams)
    .pipe(
      Effect.map(
        ({ viewer }) =>
          new Set(
            viewer.organizations.nodes.flatMap((org) =>
              (org?.teams.nodes ?? []).flatMap((team) =>
                team === null ? [] : [team.combinedSlug.toLowerCase()],
              ),
            ),
          ),
      ),
    );

/** Every pull request and issue a search finds, up to `maxPerSearch`. */
const searchAll = Effect.fn("PullRequests.searchAll")(function* (
  client: Client,
  q: string,
) {
  const found: Array<Node> = [];
  let after: string | null = null;

  do {
    const page: typeof Page.Type = yield* client.graphql(
      searchDocument,
      { q, after },
      Page,
    );

    // Anything else a search can find, such as a discussion, is left out
    for (const node of page.search.nodes)
      if (node?.__typename === "PullRequest" || node?.__typename === "Issue")
        found.push(yield* decodeNode(node));

    const { hasNextPage, endCursor } = page.search.pageInfo;

    after = hasNextPage && found.length < maxPerSearch ? endCursor : null;
  } while (after !== null);

  return found;
});

/** Everything open in one account, newest activity first, up to `maxPerSearch`. */
export const openOf = Effect.fn("PullRequests.openOf")(function* (
  client: Client,
  login: string,
) {
  const q = `user:${login} is:open archived:false sort:updated-desc`;
  const found: Array<OpenItem> = [];
  let after: string | null = null;

  do {
    const page: typeof OpenPage.Type = yield* client.graphql(
      openDocument,
      { q, after },
      OpenPage,
    );

    for (const node of page.search.nodes)
      if (node !== null)
        found.push({
          url: node.url,
          kind: node.__typename === "Issue" ? "issue" : "pull",
          repo: node.repository.nameWithOwner,
          number: node.number,
          title: node.title,
          author: node.author?.login ?? null,
          draft: node.isDraft ?? false,
          labels: (node.labels?.nodes ?? []).flatMap((label) =>
            label === null ? [] : [label.name],
          ),
          updatedAt: time(node.updatedAt),
        });

    const { hasNextPage, endCursor } = page.search.pageInfo;

    after = hasNextPage && found.length < maxPerSearch ? endCursor : null;
  } while (after !== null);

  return found;
});

/**
 * The pull requests and issues at these pages as they are now, by page; null
 * for one that's closed, merged, gone or out of reach.
 */
export const currentOf = Effect.fn("PullRequests.currentOf")(function* (
  client: Client,
  urls: ReadonlyArray<string>,
) {
  const current = new Map<string, Node | null>();

  for (let start = 0; start < urls.length; start += pageSize) {
    const batch = urls.slice(start, start + pageSize);

    const result = yield* client.graphql(
      resourcesDocument(batch.length),
      Object.fromEntries(batch.map((url, index) => [`u${index}`, url])),
      Resources,
    );

    for (const [index, url] of batch.entries()) {
      const node = result[`r${index}`] ?? null;

      current.set(
        url,
        node !== null &&
          (node.__typename === "PullRequest" || node.__typename === "Issue")
          ? yield* decodeNode(node).pipe(
              Effect.map((item) => (item.state === "OPEN" ? item : null)),
            )
          : null,
      );
    }
  }

  return current;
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
 * Who each pull request's review is asked of now, by page, read in batches of
 * aliased queries, for review request notifications no search found.
 */
export const reviewRequestsOf = Effect.fn("PullRequests.reviewRequestsOf")(
  function* (client: Client, urls: ReadonlyArray<string>) {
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

      const result = yield* client.graphql(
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
  },
);

/** The `integration: <name>` labels of the components each repository's CODEOWNERS names the user on. */
const ownedIntegrations = Effect.fn("PullRequests.ownedIntegrations")(
  function* (
    client: Client,
    repos: ReadonlyArray<string>,
    login: string,
    failed: (reason: string) => void,
  ) {
    const labels = new Set<string>();

    for (const repo of repos) {
      const file = yield* client
        .send({
          method: "GET",
          endpoint: `repos/${repo}/contents/CODEOWNERS`,
          headers: { accept: "application/vnd.github.raw" },
        })
        .pipe(
          Effect.map((response) => response.text),
          Effect.catch((error) =>
            Effect.sync(() => {
              failed(`${repo}'s CODEOWNERS: ${error.message}`);

              return "";
            }),
          ),
        );

      for (const label of ownedIn(file, login)) labels.add(label);
    }

    return labels;
  },
);

/** A search to run: what it brings in, and whether it asks for a review. */
export interface SearchPlan {
  readonly q: string;
  /** Finding an item here means its review is asked of the user. */
  readonly reviews: boolean;
  /** Brings in only what's clear to review, so a busy repository's others don't fill Watching. */
  readonly reviewOnly: boolean;
}

/** The searches a collection runs, review searches last so whatever another search found stays as it is. */
export const searchesOf = (input: {
  readonly settings: PullRequestSettings;
  readonly repos: ReadonlyArray<string>;
  readonly owned: ReadonlySet<string>;
  readonly now: number;
}): ReadonlyArray<SearchPlan> => {
  const since = new Date(input.now - input.settings.staleDays * day)
    .toISOString()
    .slice(0, 10);

  const fill = (q: string) => q.replaceAll("{since}", since);

  const orgs = [
    ...new Set(
      input.settings.crossover.codeowners.map((repo) => repo.split("/")[0]),
    ),
  ].flatMap((org) =>
    org === undefined
      ? []
      : labelSearches([...input.owned], `org:${org} is:open archived:false`),
  );

  const search = (q: string, reviews: boolean, reviewOnly: boolean) => ({
    q,
    reviews,
    reviewOnly,
  });

  // Everything in a repository the settings leave out is dropped once read,
  // so it isn't searched: a busy one costs a full search's worth of pages
  const repos = input.repos.filter(
    (repo) => !onSite(`https://github.com/${repo}`, input.settings.exclude),
  );

  return [
    search("is:open involves:@me archived:false", false, false),
    search("is:open is:pr review-requested:@me archived:false", true, false),
    ...repoSearches(repos, "is:open archived:false").map((q) =>
      search(q, false, false),
    ),
    ...input.settings.searches.map((q) => search(fill(q), false, false)),
    ...orgs.map((q) => search(q, false, false)),
    ...input.settings.reviewSearches.map((q) => search(fill(q), false, true)),
  ];
};

export interface Collected {
  /** Each item read, by its page: a pull request or issue as read, a notification on its own. */
  readonly entries: ReadonlyMap<string, Read>;
  /** Every search and read worked, so what isn't here is gone. */
  readonly complete: boolean;
  /** What first failed, while one did. */
  readonly failure: string | null;
  /** The integrations the user maintains, as `integration: <name>` labels in lower case. */
  readonly owned: ReadonlySet<string>;
}

/**
 * Collects what involves the user: the searches, then their notifications,
 * which join their item or stand as their own. Never fails: a search that
 * does is noted and leaves the collection incomplete.
 */
export const collect = Effect.fn("PullRequests.collect")(function* (
  client: Client,
  input: {
    readonly login: string;
    readonly settings: PullRequestSettings;
    readonly repos: ReadonlyArray<string>;
    readonly now: number;
  },
) {
  const failures: Array<string> = [];

  const failed = (reason: string) => {
    failures.push(reason);
  };

  const { login, settings } = input;

  const teams = yield* teamsOf(client, login).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        failed(`your teams: ${error.message}`);

        return new Set<string>();
      }),
    ),
  );

  const owned = yield* ownedIntegrations(
    client,
    settings.crossover.codeowners,
    login,
    failed,
  );

  const ignoredLabels = new Set(
    settings.ignoreLabels.map((name) => name.toLowerCase()),
  );

  const entries = new Map<string, Read>();
  const ignored = new Set<string>();

  for (const search of searchesOf({ ...input, owned })) {
    const nodes = yield* searchAll(client, search.q).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          failed(`${search.q}: ${error.message}`);

          return [];
        }),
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

      const earlier = entries.get(node.url);

      // A review request found once stays, whichever search finds it again
      const reviews =
        search.reviews ||
        (earlier?.item.signals.some((s) => s.kind === "review-requested") ??
          false);

      const entry = read(node, login, reviews, teams, settings.priorityLabels);

      if (
        search.reviewOnly &&
        earlier === undefined &&
        !entry.item.signals.some(
          (s) => s.kind === "approvable" || s.kind === "reviewable",
        )
      )
        continue;

      entries.set(node.url, entry);
    }
  }

  // Unread notifications join their item, or stand as their own
  const threads = yield* client
    .rest(
      {
        method: "GET",
        endpoint: "notifications",
        query: { per_page: 50 },
      },
      Schema.Array(Thread),
    )
    .pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          failed(`notifications: ${error.message}`);

          return [];
        }),
      ),
    );

  // A review request's notification stays after the request is withdrawn, so
  // for pull requests no search found, who's asked now is read afresh
  const requests = yield* reviewRequestsOf(
    client,
    threads.flatMap((thread) => {
      const url = pageOf(thread);

      return thread.reason === "review_requested" && !entries.has(url)
        ? [url]
        : [];
    }),
  ).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        failed(`who's asked to review: ${error.message}`);

        return new Map<string, typeof ReviewRequests.Type>();
      }),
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
    const earlier = entries.get(url);

    const extra = notificationSignals(
      thread,
      asked === undefined ? undefined : requestFor(asked, login, teams),
      earlier?.answeredAt ?? null,
    );

    if (earlier !== undefined) {
      const kinds = new Set(earlier.item.signals.map((s) => s.kind));

      entries.set(url, {
        ...earlier,
        item: {
          ...earlier.item,
          notification,
          signals: [
            ...earlier.item.signals,
            // A pull request's own read already says whether its review is
            // asked of the user now, which the notification can't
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

    entries.set(url, {
      item: {
        url,
        kind: "notification",
        repo: RepoSlug.make(thread.repository.full_name),
        number: null,
        title: thread.subject.title,
        author: null,
        yours: false,
        work: false,
        crossover: false,
        priority: priorityOf([], settings.priorityLabels),
        github: null,
        youActedLast: false,
        involved: true,
        activityAt: notification.updatedAt,
        updatedAt: notification.updatedAt,
        signals: extra,
        labels: [],
        notification,
        fingerprint: "",
      },
      answeredAt: null,
    });
  }

  return {
    entries,
    complete: failures.length === 0,
    failure: failures[0] ?? null,
    owned,
  } satisfies Collected;
});
