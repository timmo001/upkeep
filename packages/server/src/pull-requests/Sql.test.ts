/**
 * The Pull requests sheet on its real `layerSql` over S1's `:memory:` store,
 * with GitHub answered from recorded replies: nothing here reaches a real
 * pull request. A collection keeps what a search finds, joins its
 * notification, drops what no longer involves the user only when every search
 * worked, and keeps what it held when one failed; hiding comes back when the
 * item changes; the detail is read once per state of the item and reads
 * again when asked; and each action sends the one GitHub call it means, as
 * the user's token: an approval with `merge` merges only where GitHub says it
 * is ready and never turns on auto-merge, the plain merge falls back to
 * auto-merge, and nothing is sent for a review that has nothing to say.
 */
import { expect, test } from "bun:test";
import { Service as GitHub } from "@upkeep/api/github/Service";
import * as Infra from "@upkeep/api/infra/Service";
import type {
  PullRequestChange,
  PullRequestItem,
} from "@upkeep/api/pull-requests";
import {
  Duration,
  Effect,
  FileSystem,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
} from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { layerSql as checksLayer } from "../checks/Sql.ts";
import { layerTest as configLayer } from "../github/config.ts";
import { layerSql as githubLayer } from "../github/Sql.ts";
import { layer as searchLayer } from "../github/Search.ts";
import { layer as tokensLayer } from "../github/Tokens.ts";
import { recordedHttp, type Reply, type Seen } from "../github/testing.ts";
import { layer as userGitHubLayer } from "../github/UserGitHub.ts";
import { layerEnv as userTokenLayer } from "../github/UserToken.ts";
import { layer as runsLayer } from "../runs/testing.ts";
import { NotKept, PullRequests } from "./PullRequests.ts";
import { layerSql } from "./Sql.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const base = "fedcba9876543210fedcba9876543210fedcba98";
const url = "https://github.com/acme/thing/pull/7";
const other = "https://github.com/acme/thing/pull/8";

interface Comment {
  readonly author: { readonly __typename: string; readonly login: string };
  readonly createdAt: string;
}

/** A pull request as GitHub's search reads it, with the few things a test changes. */
const pull = (
  changes: {
    readonly updatedAt?: string;
    readonly comment?: Comment;
    /** Whether the user's review is still asked for; it is until they've reviewed. */
    readonly asked?: boolean;
  } = {},
) => ({
  __typename: "PullRequest",
  url,
  number: 7,
  title: "Add the thing",
  createdAt: "2026-12-10T09:00:00Z",
  updatedAt: changes.updatedAt ?? "2026-12-17T09:00:00Z",
  state: "OPEN",
  author: { __typename: "User", login: "someone" },
  repository: { nameWithOwner: "acme/thing", viewerPermission: "WRITE" },
  comments: {
    totalCount: changes.comment === undefined ? 0 : 1,
    nodes: changes.comment === undefined ? [] : [changes.comment],
  },
  participants: { nodes: [] },
  labels: { nodes: [] },
  isDraft: false,
  mergeable: "MERGEABLE",
  reviewDecision: null,
  authorAssociation: "MEMBER",
  headRefOid: sha,
  copilotReview: { nodes: [] },
  baseRefName: "main",
  headRefName: "thing",
  closingIssuesReferences: { nodes: [] },
  commits: {
    nodes: [
      {
        commit: {
          committedDate: "2026-12-16T09:00:00Z",
          statusCheckRollup: {
            state: "SUCCESS",
            contexts: {
              totalCount: 1,
              checkRunCountsByState: [{ state: "SUCCESS", count: 1 }],
              statusContextCountsByState: [],
            },
          },
        },
      },
    ],
  },
  reviewRequests:
    changes.asked === false
      ? { totalCount: 0, nodes: [] }
      : {
          totalCount: 1,
          nodes: [{ requestedReviewer: { login: "timmo001" } }],
        },
  reviewThreads: { nodes: [] },
  latestReviews: { nodes: [] },
});

const thread = (changes: { readonly unread?: boolean } = {}) => ({
  id: "55",
  reason: "review_requested",
  unread: changes.unread ?? true,
  updated_at: "2026-12-17T10:00:00Z",
  subject: {
    title: "Add the thing",
    url: "https://api.github.com/repos/acme/thing/pulls/7",
    type: "PullRequest",
  },
  repository: { full_name: "acme/thing" },
});

/** What the recorded GitHub holds, which a test changes between calls. */
interface World {
  nodes: ReadonlyArray<unknown>;
  /** What the pull request's own page reads as, `null` for one that has gone. */
  current: unknown;
  threads: ReadonlyArray<unknown>;
  /** Fails every search while set. */
  searchFails: boolean;
  /** What GitHub says of a pull request for the plain merge. */
  mergeState: string;
  /** What merge-async answers, in order, then the last again. */
  merges: ReadonlyArray<Reply>;
  /** A failed check's job log. */
  log: string;
  diff: string;
  /** Seconds each GitHub call takes, on the test clock. */
  latency: number;
  /** What GitHub says to turning on auto-merge, when it refuses. */
  autoMergeRefusal: string | null;
  /** Whether the user has a token. */
  token: boolean;
  /** Everything open in the user's own account. */
  account: ReadonlyArray<unknown>;
}

const world = (fields: Partial<World> = {}): World => ({
  account: [],
  nodes: [pull()],
  current: pull(),
  threads: [],
  searchFails: false,
  mergeState: "CLEAN",
  merges: [{ status: 200, body: { status: "merged" } }],
  log: "",
  diff: "",
  latency: 0,
  autoMergeRefusal: null,
  token: true,
  ...fields,
});

const detailResource = {
  __typename: "PullRequest",
  url: "https://github.com/acme/thing/pull/7",
  number: 7,
  title: "Do the thing",
  createdAt: "2026-12-16T09:00:00Z",
  author: { __typename: "User", login: "someone" },
  state: "OPEN",
  body: "Does the thing.<!-- hidden -->",
  isDraft: false,
  headRefName: "thing",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  authorAssociation: "MEMBER",
  repository: {
    nameWithOwner: "acme/thing",
    squashMergeAllowed: true,
    mergeCommitAllowed: false,
    rebaseMergeAllowed: true,
  },
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  baseRefOid: base,
  headRefOid: sha,
  comments: {
    nodes: [
      {
        author: { __typename: "Bot", login: "ci" },
        body: "Deployed",
        createdAt: "2026-12-17T09:00:00Z",
      },
    ],
  },
  reviewRequests: { nodes: [] },
  latestReviews: { nodes: [] },
  reviewThreads: {
    nodes: [
      {
        isResolved: false,
        isOutdated: false,
        path: "src/a.ts",
        line: 3,
        comments: {
          nodes: [
            {
              author: { __typename: "User", login: "someone" },
              body: "Why?",
              createdAt: "2026-12-17T09:00:00Z",
              diffHunk: "@@ -1 +1 @@",
            },
          ],
        },
      },
      {
        isResolved: true,
        isOutdated: false,
        path: "src/b.ts",
        line: 1,
        comments: { nodes: [] },
      },
    ],
  },
  files: { nodes: [{ path: "src/a.ts", additions: 3, deletions: 1 }] },
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: [
                {
                  __typename: "CheckRun",
                  name: "test",
                  status: "COMPLETED",
                  conclusion: "FAILURE",
                  detailsUrl: "https://github.com/acme/thing/actions/runs/1",
                  databaseId: 99,
                },
                {
                  __typename: "CheckRun",
                  name: "lint",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                  detailsUrl: null,
                  databaseId: 100,
                },
              ],
            },
          },
        },
      },
    ],
  },
  closingIssuesReferences: { nodes: [] },
};

const GraphqlBody = Schema.fromJsonString(
  Schema.Struct({
    query: Schema.String,
    variables: Schema.Struct({
      q: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String),
    }),
  }),
);

const decodeRequest = Schema.decodeUnknownSync(GraphqlBody);

const answer = (state: World, seen: ReadonlyArray<Seen>, call: Seen): Reply => {
  const { method, path } = call;

  if (path === "/graphql") {
    const { query, variables } = decodeRequest(call.body);

    if (query.includes("search(query"))
      return state.searchFails
        ? { status: 502, body: { message: "Bad gateway" } }
        : {
            status: 200,
            body: {
              data: {
                search: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: variables.q?.startsWith("user:")
                    ? state.account
                    : variables.q ===
                        "is:open is:pr review-requested:@me archived:false"
                      ? state.nodes
                      : [],
                },
              },
            },
          };

    if (query.includes("organizations("))
      return {
        status: 200,
        body: { data: { viewer: { organizations: { nodes: [] } } } },
      };

    // As GitHub does, a pull request asked for as an issue is read as one, with
    // its own address
    if (query.includes("squashMergeAllowed"))
      return {
        status: 200,
        body: {
          data: {
            resource: variables.url?.includes("/issues/")
              ? { ...detailResource, __typename: "Issue" }
              : detailResource,
          },
        },
      };

    if (query.includes("mergeStateStatus") && query.includes("id state"))
      return {
        status: 200,
        body: {
          data: {
            resource: {
              id: "PR_1",
              state: "OPEN",
              mergeStateStatus: state.mergeState,
            },
          },
        },
      };

    if (query.includes("enablePullRequestAutoMerge"))
      return state.autoMergeRefusal !== null
        ? {
            status: 200,
            body: {
              data: { enablePullRequestAutoMerge: null },
              errors: [{ message: state.autoMergeRefusal }],
            },
          }
        : {
            status: 200,
            body: {
              data: {
                enablePullRequestAutoMerge: { pullRequest: { number: 7 } },
              },
            },
          };

    if (query.includes("resource(url"))
      return {
        status: 200,
        body: { data: { r0: state.current } },
      };

    return { status: 200, body: { data: {} } };
  }

  if (path === "/user") return { status: 200, body: { login: "timmo001" } };

  // The Attention sweep beside the sheet
  if (path === "/search/issues")
    return { status: 200, body: { total_count: 0, items: [] } };

  if (method === "GET" && path === "/notifications")
    return state.searchFails
      ? { status: 502, body: { message: "Bad gateway" } }
      : { status: 200, body: state.threads };

  if (method === "GET" && path === "/notifications/threads/55")
    return { status: 200, body: state.threads[0] ?? thread() };

  if (method === "PUT" && path.endsWith("/merge-async")) {
    const index = seen.filter((each) => each.path === path).length - 1;

    return (
      state.merges[Math.min(index, state.merges.length - 1)] ?? {
        status: 500,
        body: {},
      }
    );
  }

  if (method === "GET" && path.includes("/merge-async/"))
    return { status: 200, body: { status: "merged" } };

  if (method === "GET" && path === "/repos/acme/thing/actions/jobs/99/logs")
    return { status: 200, body: null, text: state.log };

  if (method === "GET" && path === "/repos/acme/thing/pulls/7")
    return { status: 200, body: null, text: state.diff };

  if (method === "GET" && path.startsWith("/repos/acme/thing/compare/"))
    return { status: 200, body: { merge_base_commit: { sha: base } } };

  if (method === "GET" && path.startsWith("/repos/acme/thing/contents/"))
    return {
      status: 200,
      body: null,
      text: call.search.includes(sha)
        ? "export const a = 2;\n"
        : "export const a = 1;\n",
    };

  if (method === "GET" && path === "/repos/acme/thing/contents/CODEOWNERS")
    return { status: 404, body: {} };

  return { status: 200, body: {} };
};

/** The recorded GitHub, each call but the login's taking `state.latency` seconds on the test clock when it's set. */
const github = (state: World, seen: Array<Seen>) => {
  const recorded = recordedHttp((call) => answer(state, seen, call), seen);

  if (state.latency === 0) return recorded;

  const slow = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.transform(client, (response, request) =>
        request.url.endsWith("/user")
          ? response
          : Effect.sleep(Duration.seconds(state.latency)).pipe(
              Effect.andThen(response),
            ),
      ),
    ),
  ).pipe(Layer.provide(recorded));

  return Layer.merge(
    slow,
    Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
  );
};

const run = <A, E>(
  state: World,
  seen: Array<Seen>,
  body: Effect.Effect<A, E, PullRequests | GitHub | Infra.Service>,
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        layerSql.pipe(
          Layer.provideMerge(githubLayer),
          Layer.provideMerge(checksLayer),
          Layer.provideMerge(
            Layer.mergeAll(
              tokensLayer,
              searchLayer,
              userGitHubLayer.pipe(Layer.provide(userTokenLayer)),
            ).pipe(Layer.provide(github(state, seen))),
          ),
          Layer.provideMerge(
            configLayer({
              userToken: state.token
                ? Option.some(Redacted.make("user-token"))
                : Option.none(),
            }),
          ),
          Layer.provideMerge(runsLayer()),
        ),
      ),
    ),
  );

const mutating = (seen: ReadonlyArray<Seen>) =>
  seen.filter(
    (call) =>
      call.method !== "GET" &&
      !(call.path === "/graphql" && !call.body.includes("mutation")),
  );

const AnyBody = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    merge_method: Schema.optionalKey(Schema.String),
    merge_action: Schema.optionalKey(Schema.String),
  }),
);

const decodeAnyBody = Schema.decodeUnknownSync(AnyBody);

/** What was sent to one path, in order. */
const bodiesTo = (seen: ReadonlyArray<Seen>, path: string) =>
  seen.flatMap((call) =>
    call.path === path ? [decodeAnyBody(call.body)] : [],
  );

/** The paths a PATCH was sent to. */
const patched = (seen: ReadonlyArray<Seen>) =>
  seen.flatMap((call) => (call.method === "PATCH" ? [call.path] : []));

const AutoMerge = Schema.fromJsonString(
  Schema.Struct({
    variables: Schema.Struct({ id: Schema.String, method: Schema.String }),
  }),
);

const decodeAutoMerge = Schema.decodeUnknownSync(AutoMerge);

test("a refresh keeps what the search finds with its notification, and the whole list agrees with the feed", async () => {
  const seen: Array<Seen> = [];

  const result = await run(
    world({ threads: [thread()] }),
    seen,
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const feed = yield* Ref.make<ReadonlyArray<PullRequestChange>>([]);

      const reading = yield* sheet.changes.pipe(
        Stream.runForEach((change) =>
          Ref.update(feed, (all) => [...all, change]),
        ),
        Effect.forkChild,
      );

      yield* Effect.yieldNow;

      const before = yield* sheet.list;
      const list = yield* sheet.refresh({ force: false });

      yield* Effect.yieldNow;
      yield* Fiber.interrupt(reading);

      return { before, list, feed: yield* Ref.get(feed) };
    }),
  );

  expect(result.before.items).toEqual([]);
  expect(result.before.refreshedAt).toBeNull();
  expect(result.list.login).toBe("timmo001");
  expect(result.list.available).toBe(true);
  expect(result.list.error).toBeNull();
  expect(result.list.refreshedAt).not.toBeNull();

  const [item] = result.list.items;

  expect(result.list.items).toHaveLength(1);
  expect(item?.url).toBe(url);
  expect(item?.section).toBe("needs-you");
  expect(item?.notification?.id).toBe("55");
  expect(item?.github?.headSha).toBe(sha);

  expect(result.feed.map((change) => change._tag)).toEqual([
    "Collecting",
    "Upsert",
    "Collected",
  ]);

  // Everything GitHub was asked was asked as the user's token
  expect(new Set(seen.map((call) => call.authorization))).toEqual(
    new Set(["Bearer user-token"]),
  );
});

test("a refresh asked for again within a minute doesn't read GitHub again unless forced, and a failed search keeps what was held", async () => {
  const seen: Array<Seen> = [];
  const state = world();

  const result = await run(
    state,
    seen,
    Effect.gen(function* () {
      const sheet = yield* PullRequests;

      yield* sheet.refresh({ force: false });

      const searches = () =>
        seen.filter((call) => call.body.includes("search(query")).length;

      const first = searches();

      yield* sheet.refresh({ force: false });

      const second = searches();

      // Nothing found now, but one search failed, so nothing is known to be gone
      state.nodes = [];
      state.searchFails = true;

      yield* sheet.refresh({ force: true });

      const failed = yield* sheet.list;

      state.searchFails = false;

      yield* sheet.refresh({ force: true });

      const gone = yield* sheet.list;

      return { first, second, failed, gone };
    }),
  );

  expect(result.second).toBe(result.first);
  expect(result.failed.items).toHaveLength(1);
  expect(result.failed.error).not.toBeNull();
  expect(result.gone.items).toEqual([]);
  expect(result.gone.error).toBeNull();
});

const fresh = <A, E>(
  state: World,
  seen: Array<Seen>,
  body: (sheet: PullRequests["Service"]) => Effect.Effect<A, E>,
) =>
  run(
    state,
    seen,
    Effect.gen(function* () {
      const sheet = yield* PullRequests;

      yield* sheet.refresh({ force: false });

      return yield* body(sheet);
    }),
  );

test("everything open in the user's account is read at most once a minute", async () => {
  const issue = "https://github.com/timmo001/thing/issues/3";

  const state = world({
    account: [
      {
        __typename: "Issue",
        url: issue,
        number: 3,
        title: "A nobody's issue",
        updatedAt: "2026-12-01T08:00:00Z",
        repository: { nameWithOwner: "timmo001/thing" },
        author: { login: "someone" },
        labels: { nodes: [{ name: "bug" }] },
      },
    ],
  });

  const seen: Array<Seen> = [];

  const result = await fresh(state, seen, (sheet) =>
    Effect.gen(function* () {
      const reads = () =>
        seen.filter((call) => call.body.includes("user:timmo001")).length;

      const first = yield* sheet.open;

      yield* sheet.open;

      const within = reads();

      yield* TestClock.adjust("2 minutes");
      yield* sheet.open;

      return { first: first.items, within, after: reads() };
    }),
  );

  expect(result).toMatchObject({
    first: [{ url: issue, kind: "issue", draft: false, labels: ["bug"] }],
    within: 1,
    after: 2,
  });
});

test("hiding an item until it changes, or for good, and bringing it back", async () => {
  const state = world();

  const result = await fresh(state, [], (sheet) =>
    Effect.gen(function* () {
      const states: Array<ReadonlyArray<boolean>> = [];

      const note = (item: PullRequestItem | null) => {
        states.push([item?.hidden ?? false, item?.hiddenForever ?? false]);
      };

      note(yield* sheet.hide({ url, hide: "until-changed" }));

      // It changes: a comment lands
      state.nodes = [
        pull({
          updatedAt: "2026-12-18T08:00:00Z",
          comment: {
            author: { __typename: "User", login: "someone" },
            createdAt: "2026-12-18T08:00:00Z",
          },
        }),
      ];

      yield* TestClock.adjust("2 minutes");
      yield* sheet.refresh({ force: true });

      note((yield* sheet.list).items[0] ?? null);

      note(yield* sheet.hide({ url, hide: "forever" }));

      yield* TestClock.adjust("2 minutes");
      yield* sheet.refresh({ force: true });

      note((yield* sheet.list).items[0] ?? null);

      note(yield* sheet.hide({ url, hide: "shown" }));

      const missing = yield* sheet
        .hide({ url: other, hide: "forever" })
        .pipe(Effect.flip);

      return { states, missing };
    }),
  );

  expect(result).toEqual({
    states: [
      [true, false],
      [false, false],
      [false, true],
      [false, true],
      [false, false],
    ],
    missing: new NotKept({ url: other }),
  });
});

test("a new link is sent out without bringing a hidden item back", async () => {
  const state = world();
  const seen: Array<Seen> = [];

  const result = await run(
    state,
    seen,
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      yield* sheet.refresh({ force: true });
      yield* sheet.hide({ url, hide: "until-changed" });

      const feed = yield* Ref.make<ReadonlyArray<PullRequestChange>>([]);

      const reading = yield* sheet.changes.pipe(
        Stream.runForEach((change) =>
          Ref.update(feed, (all) => [...all, change]),
        ),
        Effect.forkChild,
      );

      state.nodes = [
        {
          ...pull(),
          closingIssuesReferences: {
            nodes: [
              {
                url: "https://github.com/acme/thing/issues/3",
                number: 3,
                title: "The thing is missing",
                state: "OPEN",
                repository: { nameWithOwner: "acme/thing" },
              },
            ],
          },
        },
      ];

      yield* TestClock.adjust("2 minutes");
      const list = yield* sheet.refresh({ force: true });
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(reading);

      return { item: list.items[0], feed: yield* Ref.get(feed) };
    }),
  );

  expect(result.item?.hidden).toBe(true);
  expect(result.item?.links?.map((link) => link.number)).toEqual([3]);
  expect(result.feed.length).toBeGreaterThan(0);
});

test("the detail is read once for an item as it is, again when asked, with failed checks' logs cut to the last forty lines", async () => {
  const seen: Array<Seen> = [];

  const log = Array.from(
    { length: 60 },
    (_, index) => `2026-12-17T09:00:00.000Z line ${index + 1}`,
  ).join("\n");

  const result = await fresh(
    world({
      log,
      diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n",
    }),
    seen,
    (sheet) =>
      Effect.gen(function* () {
        const first = yield* sheet.detail({ url, fresh: false });
        const second = yield* sheet.detail({ url, fresh: false });
        const third = yield* sheet.detail({ url, fresh: true });

        return { first, second, third };
      }),
  );

  const reads = seen.filter((call) => call.body.includes("squashMergeAllowed"));

  expect(reads).toHaveLength(2);
  expect(result.first.cached).toBe(false);
  expect(result.second.cached).toBe(true);
  expect(result.third.cached).toBe(false);

  const { detail } = result.first;

  expect(detail.body).toBe("Does the thing.");
  expect(detail.headSha).toBe(sha);
  expect(detail.mergeMethods).toEqual(["squash", "rebase"]);
  expect(detail.threads).toHaveLength(1);
  expect(detail.threads[0]?.hunk).toBe("@@ -1 +1 @@");
  expect(detail.comments[0]?.bot).toBe(true);
  expect(detail.diff).toContain("diff --git a/src/a.ts b/src/a.ts");
  expect(detail.checks.map((check) => check.state)).toEqual([
    "failed",
    "passed",
  ]);

  const lines = detail.checks[0]?.log?.split("\n") ?? [];

  expect(lines).toHaveLength(40);
  expect(lines[0]).toBe("line 21");
  expect(lines.at(-1)).toBe("line 60");
  expect(detail.checks[1]?.log).toBeNull();
  expect(detail.semantic.map((file) => file.path)).toEqual(["src/a.ts"]);
});

test("an item that isn't on the sheet is read from GitHub for a minute at a time, and takes no action", async () => {
  const seen: Array<Seen> = [];
  const asIssue = "https://github.com/acme/thing/issues/7";

  const result = await fresh(world(), seen, (sheet) =>
    Effect.gen(function* () {
      const first = yield* sheet.detail({ url: asIssue, fresh: false });
      const second = yield* sheet.detail({ url: asIssue, fresh: false });

      yield* TestClock.adjust("2 minutes");

      const later = yield* sheet.detail({ url: asIssue, fresh: false });

      const unreadable = yield* sheet
        .detail({ url: "https://github.com/acme/thing", fresh: false })
        .pipe(Effect.flip);

      const approve = yield* sheet
        .review({ url: asIssue, event: "approve", body: null })
        .pipe(Effect.flip);

      return { first, second, later, unreadable, approve };
    }),
  );

  expect(result.first.detail.url).toBe(asIssue);
  expect(result.first.detail.header).toMatchObject({
    url,
    kind: "pull",
    repo: "acme/thing",
    number: 7,
    title: "Do the thing",
  });
  expect([
    result.first.cached,
    result.second.cached,
    result.later.cached,
  ]).toEqual([false, true, false]);
  // Each read asks by the address given, then by the pull request's own
  expect(
    seen.filter((call) => call.body.includes("squashMergeAllowed")),
  ).toHaveLength(4);
  expect(result.unreadable._tag).toBe("NotReadable");
  expect(result.approve._tag).toBe("NotKept");
  expect(mutating(seen)).toEqual([]);
});

test("an approval is one review with its words, and changes asked for or a comment need words", async () => {
  const seen: Array<Seen> = [];

  const result = await fresh(world(), seen, (sheet) =>
    Effect.gen(function* () {
      const approved = yield* sheet.review({
        url,
        event: "approve",
        body: "Looks good",
      });

      const silent = yield* sheet
        .review({ url, event: "request-changes", body: "  " })
        .pipe(Effect.flip);

      const asked = yield* sheet.review({
        url,
        event: "request-changes",
        body: "Rename it",
      });

      return { approved, silent, asked };
    }),
  );

  const reviews = bodiesTo(seen, "/repos/acme/thing/pulls/7/reviews");

  expect(reviews).toEqual([
    { event: "APPROVE", body: "Looks good" },
    { event: "REQUEST_CHANGES", body: "Rename it" },
  ]);

  expect(result.approved.message).toBe("Approved acme/thing#7");
  expect(result.approved.merged).toBeUndefined();
  expect(result.approved.item?.url).toBe(url);
  expect(result.silent._tag).toBe("ActionRefused");
  expect(result.asked.message).toBe("Asked for changes on acme/thing#7");
});

test("approve and merge merges only through the async merge, and a merge GitHub won't take is an approval that says why, never auto-merge", async () => {
  const seen: Array<Seen> = [];

  const result = await fresh(
    world({
      merges: [
        { status: 200, body: { status: "merged" } },
        {
          status: 200,
          body: {
            status: "failed",
            details: { message: "Required status checks are expected" },
          },
        },
      ],
    }),
    seen,
    (sheet) =>
      Effect.gen(function* () {
        const merged = yield* sheet.review({
          url,
          event: "approve",
          body: null,
          merge: "squash",
        });

        const refused = yield* sheet.review({
          url,
          event: "approve",
          body: null,
          merge: "rebase",
        });

        return { merged, refused };
      }),
  );

  expect(bodiesTo(seen, "/repos/acme/thing/pulls/7/merge-async")).toEqual([
    { merge_method: "squash", merge_action: "default" },
    { merge_method: "rebase", merge_action: "default" },
  ]);

  expect(result.merged.merged).toBe("merged");
  expect(result.refused.merged).toBeUndefined();
  expect(result.refused.notMerged).toBe("Required status checks are expected");
  expect(
    seen.some((call) => call.body.includes("enablePullRequestAutoMerge")),
  ).toBe(false);
});

test("the plain merge goes through the async merge when GitHub says it's ready, waits while it's pending, and turns on auto-merge when it isn't ready", async () => {
  const seen: Array<Seen> = [];

  const state = world({
    merges: [
      {
        status: 200,
        body: { status: "pending", details: { uuid: "abc" } },
      },
    ],
  });

  const result = await fresh(state, seen, (sheet) =>
    Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(
        sheet.merge({ url, method: "squash" }),
      );

      yield* Effect.yieldNow;
      yield* TestClock.adjust("3 seconds");

      const ready = yield* Fiber.join(waiting);

      state.mergeState = "BLOCKED";

      const blocked = yield* sheet.merge({ url, method: "merge" });

      return { ready, blocked };
    }),
  );

  expect(result.ready.merged).toBe("merged");
  expect(result.blocked.merged).toBe("auto-merge");

  expect(
    seen.filter((call) => call.path.endsWith("/merge-async/abc")),
  ).toHaveLength(1);

  const autoMerge = seen.flatMap((call) =>
    call.body.includes("enablePullRequestAutoMerge")
      ? [decodeAutoMerge(call.body)]
      : [],
  );

  expect(autoMerge).toEqual([{ variables: { id: "PR_1", method: "MERGE" } }]);
});

test("a merge or approval leaves an item that has gone off the list, and a comment is one comment", async () => {
  const seen: Array<Seen> = [];
  const state = world();

  const result = await fresh(state, seen, (sheet) =>
    Effect.gen(function* () {
      const comment = yield* sheet.comment({ url, body: "Thanks" });

      // Merged now: its page reads as closed
      state.current = null;

      const merged = yield* sheet.merge({ url, method: "squash" });
      const list = yield* sheet.list;

      return { comment, merged, list };
    }),
  );

  expect(bodiesTo(seen, "/repos/acme/thing/issues/7/comments")).toEqual([
    { body: "Thanks" },
  ]);

  expect(result.comment.item?.url).toBe(url);
  expect(result.merged.item).toBeNull();
  expect(result.list.items).toEqual([]);
});

test("marking read marks the item's notification and reads it afresh, and an item with none has nothing to mark", async () => {
  const seen: Array<Seen> = [];
  const state = world({ threads: [thread()] });

  const result = await fresh(state, seen, (sheet) =>
    Effect.gen(function* () {
      state.threads = [thread({ unread: false })];

      return yield* sheet.markRead({ url });
    }),
  );

  expect(patched(seen)).toEqual(["/notifications/threads/55"]);
  expect(result.message).toBe("Marked read");
  expect(result.item?.notification?.unread).toBe(false);

  const quiet: Array<Seen> = [];

  const none = await fresh(world(), quiet, (sheet) =>
    sheet.markRead({ url }).pipe(Effect.flip),
  );

  expect(none._tag).toBe("ActionRefused");
  expect(patched(quiet)).toEqual([]);
});

test("an item from a repository the work coordinator holds is work, and any other is personal", async () => {
  const mine = pull();

  const theirs = {
    ...pull(),
    url: "https://github.com/home-assistant/frontend/pull/9",
    number: 9,
    repository: {
      nameWithOwner: "home-assistant/frontend",
      viewerPermission: "READ",
    },
  };

  const result = await fresh(world({ nodes: [mine, theirs] }), [], (sheet) =>
    Effect.gen(function* () {
      const items = (yield* sheet.list).items;

      return Object.fromEntries(items.map((item) => [item.repo, item.work]));
    }),
  );

  expect(result).toEqual({
    "home-assistant/frontend": true,
    "acme/thing": false,
  });
});

test("the settings are kept and read back", async () => {
  const result = await run(
    world(),
    [],
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const before = yield* sheet.settings;

      yield* sheet.setSettings({
        ...before,
        staleDays: 30,
        priorityLabels: ["priority: 1"],
      });

      return { before, after: yield* sheet.settings };
    }),
  );

  expect(result.before.staleDays).toBe(14);
  expect(result.after.staleDays).toBe(30);
  expect(result.after.priorityLabels).toEqual(["priority: 1"]);
});

test("the sheet opens on work's scope in work time, and on All when the split doesn't follow it", async () => {
  const opened = await run(
    world(),
    [],
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const infra = yield* Infra.Service;
      const following = (yield* sheet.list).opensOn;

      yield* infra.setSettings(
        Object.assign({}, yield* infra.settings(), {
          quietFollowsWorkTime: false,
        }),
      );

      return [following, (yield* sheet.list).opensOn];
    }),
  );

  expect(opened).toEqual(["work", "all"]);
});

test("a pull request the user has reviewed is no longer one asking for their review", async () => {
  const state = world();

  const result = await fresh(state, [], (sheet) =>
    Effect.gen(function* () {
      const before = (yield* sheet.list).items[0];

      // Their review took them off the pull request's reviewers
      state.current = pull({ asked: false });

      const reviewed = yield* sheet.review({
        url,
        event: "approve",
        body: null,
      });

      return { before, after: reviewed.item };
    }),
  );

  expect(result.before?.signals.map((signal) => signal.kind)).toContain(
    "review-requested",
  );

  expect(result.before?.section).toBe("needs-you");
  expect(result.after).not.toBeNull();

  expect(result.after?.signals.map((signal) => signal.kind)).not.toContain(
    "review-requested",
  );

  expect(result.after?.section).not.toBe("needs-you");
});

const feedOf = (sheet: PullRequests["Service"]) =>
  Effect.gen(function* () {
    const feed = yield* Ref.make<ReadonlyArray<PullRequestChange>>([]);

    const reading = yield* sheet.changes.pipe(
      Stream.runForEach((change) =>
        Ref.update(feed, (all) => [...all, change]),
      ),
      Effect.forkChild,
    );

    yield* Effect.yieldNow;

    return { feed, reading };
  });

/** Lets the fibers that are ready run, which is all a test clock leaves to wait for. */
const settle = Effect.forEach(
  Array.from({ length: 10 }),
  () => Effect.yieldNow,
);

test("a client that gives up on a refresh doesn't stop the collection, which finishes and tells the feed", async () => {
  const state = world({ latency: 1 });

  const result = await run(
    state,
    [],
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const { feed, reading } = yield* feedOf(sheet);

      const client = yield* Effect.forkChild(sheet.refresh({ force: true }));

      yield* settle;

      const during = yield* sheet.list;

      yield* Fiber.interrupt(client);
      yield* TestClock.adjust("2 minutes");
      yield* settle;

      const after = yield* sheet.list;

      yield* Fiber.interrupt(reading);

      return { during, after, feed: yield* Ref.get(feed) };
    }),
  );

  expect(result.during.collecting).toBe(true);
  expect(result.during.items).toEqual([]);
  expect(result.after.collecting).toBe(false);
  expect(result.after.refreshedAt).not.toBeNull();
  expect(result.after.items.map((item) => item.url)).toEqual([url]);

  expect(result.feed.map((change) => change._tag)).toEqual([
    "Collecting",
    "Upsert",
    "Collected",
  ]);
});

test("collections never overlap: refreshes join the one running, and changing the settings while it runs collects once more after it", async () => {
  const state = world({ latency: 1 });

  const result = await run(
    state,
    [],
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const { feed, reading } = yield* feedOf(sheet);

      const first = yield* Effect.forkChild(sheet.refresh({ force: true }));

      yield* settle;

      const settings = yield* sheet.settings;

      yield* sheet.setSettings({ ...settings, staleDays: 30 });

      const second = yield* Effect.forkChild(sheet.refresh({ force: true }));

      yield* settle;
      yield* TestClock.adjust("3 minutes");
      yield* settle;

      const lists = [yield* Fiber.join(first), yield* Fiber.join(second)];

      yield* Fiber.interrupt(reading);

      return { lists, feed: yield* Ref.get(feed) };
    }),
  );

  expect(
    result.feed
      .map((change) => change._tag)
      .filter((tag) => tag === "Collecting" || tag === "Collected"),
  ).toEqual(["Collecting", "Collected", "Collecting", "Collected"]);

  expect(result.lists.map((list) => list.collecting)).toEqual([false, false]);
  expect(result.lists.map((list) => list.staleDays)).toEqual([30, 30]);
});

test("without a token nothing is collected and no error is kept", async () => {
  const seen: Array<Seen> = [];

  const result = await run(
    world({ token: false }),
    seen,
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const { feed, reading } = yield* feedOf(sheet);

      const settings = yield* sheet.settings;

      yield* sheet.setSettings({ ...settings, staleDays: 30 });

      const refreshed = yield* sheet.refresh({ force: true });

      yield* settle;
      yield* Fiber.interrupt(reading);

      return { refreshed, feed: yield* Ref.get(feed) };
    }),
  );

  expect(result.refreshed.available).toBe(false);
  expect(result.refreshed.error).toBeNull();
  expect(result.refreshed.refreshedAt).toBeNull();
  expect(result.feed).toEqual([]);
  expect(seen.some((call) => call.path === "/graphql")).toBe(false);
});

test("GitHub refusing auto-merge in its answer is a refusal with its words, not GitHub being down", async () => {
  const refusal =
    "Pull request is not in the correct state to enable auto-merge";

  const result = await fresh(
    world({ mergeState: "BLOCKED", autoMergeRefusal: refusal }),
    [],
    (sheet) => sheet.merge({ url, method: "squash" }).pipe(Effect.flip),
  );

  expect(result._tag).toBe("ActionRefused");
  expect(result.message).toBe(refusal);
});
