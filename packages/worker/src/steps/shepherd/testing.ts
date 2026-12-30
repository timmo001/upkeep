/**
 * What the shepherd step's tests and Tear model run against: a GitHub held in
 * memory (one pull request on `feature`, and an optional one stacked on it),
 * real Checkouts over `file://` origins, the real GitHub, Work, Held, Runs and
 * Checks services on their `layerSql` over `:memory:`, and stand-ins only for
 * the agent, which commits what it's told to and ends with the row it's told
 * to pick, and the repository's check. `open` builds one of them with the
 * pull request handed over to Shepherd, `pass` runs one pass of the step
 * (`check`, then `act`, as the executor does) and `close` tears it down.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { cpSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Trigger } from "@upkeep/api/automations/Schema";
import {
  CoordinatorId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  RepoSlug,
  SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import {
  isBound,
  type Finding,
  StepCall,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import { Service as Work } from "@upkeep/api/work/Service";
import { layerSql as checksLayer } from "@upkeep/server/checks/Sql";
import { layerTest as configLayer } from "@upkeep/server/github/config";
import { layer as searchLayer } from "@upkeep/server/github/Search";
import { layerSql } from "@upkeep/server/github/Sql";
import { definition, recordedHttp } from "@upkeep/server/github/testing";
import { layer as tokensLayer } from "@upkeep/server/github/Tokens";
import { Fixture, layer as runsLayer } from "@upkeep/server/runs/testing";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Random,
  Redacted,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { AgentRun, type ReviewResult } from "../../agents/run/AgentRun.ts";
import { CheckRunner } from "../../agents/run/Checks.ts";
import {
  Checkouts,
  layer as checkoutsLayer,
} from "../../checkouts/Checkouts.ts";
import { GitAuth } from "../../checkouts/GitAuth.ts";
import {
  bot,
  outsidePush,
  removeRoot,
  seedOrigin,
  sh,
  tempRoot,
  tipOn,
  tryGit,
} from "../../checkouts/testing.ts";
import { layerOf, type File } from "../../runtime/Config.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { claimedRun } from "../../runtime/fixtures.ts";
import { layerWith as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";

export const repoName = "acme/widgets";

/** The user's fork of it, once a test moves the branch there with {@link toFork}. */
export const forkName = "me/widgets";

export const branch = "feature";

/** The branch of the pull request stacked on `feature`, when there is one. */
export const upper = "upper";

export const monday = Date.parse("2026-12-14T12:00:00.000Z");

export const night = Date.parse("2026-12-14T23:30:00.000Z");

export const hour = 3_600_000;

export type Row = "ship" | "ask" | "failing-check";

/**
 * What happens while the agent works; with `leaves` it edits its first file
 * again and leaves that out of its commit, with `uncommitted` it commits nothing,
 * and with `unmerged` it leaves a merge stopped on a conflict.
 *
 * With `join` a person comments in the newest open thread.
 */
export type Mid =
  | "none"
  | "workOn"
  | "outside"
  | "stop"
  | "join"
  | "fail"
  | "leaves"
  | "uncommitted"
  | "unmerged";

export type Mode = "watch" | "fix" | "sweep";

export const decodeRepo = Schema.decodeUnknownSync(RepoSlug);

const decodeMachine = Schema.decodeUnknownSync(MachineId);

const decodeCoordinator = Schema.decodeUnknownSync(CoordinatorId);

const decodeSession = Schema.decodeUnknownSync(SessionId);

export interface Comment {
  readonly id: string;
  readonly login: string;
  readonly body: string;
  readonly at: number;
  readonly bot?: boolean;
}

export interface Notification {
  readonly id: string;
  readonly type: "PullRequest" | "CheckSuite";
  readonly title: string;
  readonly url: string | null;
}

/** A review thread on `a.txt`, its comments oldest first. */
export interface Thread {
  readonly id: string;
  resolved: boolean;
  readonly comments: Array<Comment>;
  /** It has more comments than a read returns. */
  more?: boolean;
  /** How many comments it had when the agent last ran. */
  heard?: number;
  /** Set when it was resolved over a person who spoke after that. */
  closedOn?: boolean;
}

/** What GitHub says, and where the origins are. */
export interface World {
  state: "OPEN" | "MERGED";
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  failHead: string | null;
  /** A pull request stacked on `feature`, on the branch `upper`. */
  stacked: boolean;
  /** The App's bot as the server names it, none when it can't. */
  coAuthor: Option.Option<string>;
  /** Set when GitHub won't say who can write: what reading CODEOWNERS answers. */
  codeowners?: { readonly status: number; readonly text: string };
  /** The number of each pull request GitHub was asked about. */
  readonly asked: Array<unknown>;
  readonly comments: Array<Comment>;
  /** Reviews asking for changes. */
  readonly reviews: Array<Comment>;
  readonly threads: Array<Thread>;
  /** Who made it a draft and when, or null when it isn't one. */
  draft: { readonly by: "Bot" | "User"; readonly at: number } | null;
  /** The fork the pull request's branch is on, and who owns it; see {@link toFork}. */
  fork: { readonly owner: string; readonly deleted: boolean } | null;
  /** What GitHub won't do; `read` is reading a thread again. */
  readonly refuses: Set<"reply" | "resolve" | "ready" | "read">;
  /** What was sent to Inbox threads; `subject` is set when it was sent by subject. */
  readonly inbox: Array<{
    readonly thread: string;
    readonly body: string;
    readonly subject?: string;
  }>;
  inboxDown: boolean;
  readonly notifications: Array<Notification>;
  /** The ids of the notification threads marked done. */
  readonly done: Array<string>;
  clock: number;
  readonly root: string;
}

/** What the stand-in agent does next, and what it saw. */
export interface Probe {
  calls: number;
  active: number;
  maxActive: number;
  repeats: number;
  row: Row;
  mid: Mid;
  workOn: string | null;
  /** The repository `workOn` takes the branch of. */
  workOnRepo: string;
  work: WorkId | null;
  /** The files it writes and commits, or one small file by default. */
  files: ReadonlyArray<{ readonly name: string; readonly content: string }>;
  /** Git the agent runs itself, in its worktree: before it writes its files, and after it commits them. */
  before: ((worktree: string) => void) | null;
  after: ((worktree: string) => void) | null;
  /** What it adds after its row line, such as `Item 1: reply ...`. */
  talk: string;
  /** The row it names, in place of the one `row` stands for. */
  rowLine: string | null;
  /** The review it reports having had, or none. */
  review: ReviewResult | null;
  readonly prompts: Array<{
    readonly run: string;
    readonly ids: ReadonlyArray<string>;
    readonly text: string;
    readonly ref: string | undefined;
    readonly worktree: string;
    readonly review: boolean;
  }>;
  readonly settled: Set<string>;
  readonly outsiders: Array<string>;
  checkFails: boolean;
}

export const newProbe = (): Probe => ({
  calls: 0,
  active: 0,
  maxActive: 0,
  repeats: 0,
  row: "ship",
  mid: "none",
  workOn: null,
  workOnRepo: repoName,
  work: null,
  files: [],
  before: null,
  after: null,
  talk: "",
  rowLine: null,
  review: null,
  prompts: [],
  settled: new Set(),
  outsiders: [],
  checkFails: false,
});

export const newWorld = (root: string): World => ({
  state: "OPEN",
  mergeable: "MERGEABLE",
  failHead: null,
  stacked: false,
  coAuthor: Option.some(bot),
  comments: [],
  asked: [],
  reviews: [],
  threads: [],
  draft: null,
  fork: null,
  refuses: new Set(),
  inbox: [],
  inboxDown: false,
  notifications: [],
  done: [],
  clock: monday,
  root,
});

const rowText: Readonly<Record<Row, string>> = {
  ship: "Small docs, strings, skill text",
  ask: "Turning down a person's comment",
  "failing-check": "Small docs, strings, skill text",
};

const decoder = new TextDecoder();

const textOf = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? decoder.decode(request.body.body)
    : "{}";

const GraphqlBody = Schema.Struct({
  query: Schema.String,
  variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const json = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: Schema.Json,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );

const iso = (at: number) => new Date(at).toISOString();

export const originOf = (world: World) =>
  `${world.root}/origins/${repoName}.git`;

export const forkOrigin = (world: World, repo = forkName) =>
  `${world.root}/origins/${repo}.git`;

/** The pull request's head; on a fork, the base's `refs/pull/1/head` is brought up to it, as GitHub does. */
export const headOf = (world: World) => {
  if (world.fork === null) return tipOn(world.root, repoName, branch) ?? "";

  if (!world.fork.deleted)
    sh(originOf(world), [
      "fetch",
      "--quiet",
      forkOrigin(world),
      `+refs/heads/${branch}:refs/pull/1/head`,
    ]);

  return sh(originOf(world), ["rev-parse", "refs/pull/1/head"]);
};

/** Moves pull request 1's branch to a fork, leaving the base repository only its ref. */
export const toFork = (world: World, owner = "me") => {
  sh(world.root, [
    "clone",
    "--quiet",
    "--bare",
    originOf(world),
    forkOrigin(world),
  ]);
  world.fork = { owner, deleted: false };
  headOf(world);
  sh(originOf(world), ["update-ref", "-d", `refs/heads/${branch}`]);
};

const headRepositoryOf = (world: World) => {
  if (world.fork === null) return { nameWithOwner: repoName };

  return world.fork.deleted
    ? null
    : {
        nameWithOwner: forkName,
        isArchived: false,
        owner: { login: world.fork.owner },
        viewerPermission: "WRITE",
      };
};

/** A pull request stacked on `feature`, as the stack walk finds it. */
const layerNode = {
  number: 2,
  title: "Upper",
  headRefName: upper,
  baseRefName: branch,
  isCrossRepository: false,
};

/** A request for changes, and a bot's or a person's draft, as the timeline has them. */
const timelineOf = (world: World) => [
  ...world.reviews.map((each) => ({
    __typename: "PullRequestReview",
    state: "CHANGES_REQUESTED",
    submittedAt: iso(each.at),
  })),
  ...(world.draft === null
    ? []
    : [
        {
          __typename: "ConvertToDraftEvent",
          createdAt: iso(world.draft.at),
          actor: { __typename: world.draft.by },
        },
      ]),
];

const MutationVariables = Schema.Struct({
  threadId: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
});

const mutate = (
  world: World,
  query: string,
  variables: typeof GraphqlBody.Type.variables,
  write: number,
): Schema.Json => {
  const refused = { errors: [{ message: "Refused" }] };

  const { threadId: id = "", body = "" } = Schema.decodeUnknownSync(
    MutationVariables,
  )(variables ?? {});

  const thread = world.threads.find((each) => each.id === id);

  if (query.includes("resolveReviewThread")) {
    if (world.refuses.has("resolve")) return refused;

    if (thread !== undefined) {
      thread.resolved = true;
      thread.closedOn ||= thread.comments
        .slice(thread.heard ?? thread.comments.length)
        .some((each) => each.bot !== true && each.login !== "me");
    }

    return {
      data: { resolveReviewThread: { thread: { id, isResolved: true } } },
    };
  }

  if (query.includes("addPullRequestReviewThreadReply")) {
    if (world.refuses.has("reply")) return refused;

    const comment = `own${write}`;

    thread?.comments.push({
      id: comment,
      login: "me",
      body,
      at: world.clock + 1000,
    });

    return {
      data: {
        addPullRequestReviewThreadReply: {
          comment: { id: comment, url: `https://github.com/${comment}` },
        },
      },
    };
  }

  if (query.includes("markPullRequestReadyForReview")) {
    if (world.refuses.has("ready")) return refused;

    world.draft = null;
  }

  return { data: {} };
};

/**
 * GitHub as the step reads it: pull request 1 on `feature`, answered from the
 * world and the origin's branch. `writes` counts what's said or changed on it.
 */
export const newClient = (world: World, writes: { n: number }) =>
  HttpClient.make((request, url) => {
    const path = decodeURIComponent(url.pathname);

    if (path === "/graphql") {
      const { query, variables } = Schema.decodeUnknownSync(
        Schema.fromJsonString(GraphqlBody),
      )(textOf(request));

      if (query.includes("mutation")) {
        writes.n += 1;

        return json(request, 200, mutate(world, query, variables, writes.n));
      }

      // A thread read again just before anything is said in it
      if (query.includes("... on PullRequestReviewThread")) {
        if (world.refuses.has("read"))
          return json(request, 200, { errors: [{ message: "Refused" }] });

        const thread = world.threads.find(
          (each) => each.id === variables?.["thread"],
        );

        return json(request, 200, {
          data: {
            viewer: { login: "me" },
            node:
              thread === undefined
                ? null
                : {
                    comments: {
                      pageInfo: { hasNextPage: thread.more === true },
                      nodes: thread.comments.map((comment) => ({
                        id: comment.id,
                        author: {
                          login: comment.login,
                          ...(comment.bot && { __typename: "Bot" }),
                        },
                        body: comment.body,
                        url: `https://github.com/${repoName}/pull/1#${comment.id}`,
                      })),
                    },
                  },
          },
        });
      }

      if (query.includes("viewerPermission"))
        return json(request, 200, {
          data: {
            viewer: { login: "me" },
            repository: {
              pullRequest: {
                isCrossRepository: world.fork !== null,
                headRepository: headRepositoryOf(world),
              },
            },
          },
        });

      if (query.includes("timelineItems"))
        return json(request, 200, {
          data: {
            repository: {
              pullRequest: {
                isDraft: world.draft !== null,
                timelineItems: { nodes: timelineOf(world) },
              },
            },
          },
        });

      if (query.includes("pullRequests(")) {
        const above =
          query.includes("baseRefName:") &&
          world.stacked &&
          variables?.["branch"] === branch;

        return json(request, 200, {
          data: {
            repository: {
              pullRequests: { nodes: above ? [layerNode] : [] },
            },
          },
        });
      }

      const head = headOf(world);

      world.asked.push(variables?.["number"]);
      const failing = world.failHead === head;
      const full = query.includes("reviewThreads");

      const rollup = {
        state: failing ? "FAILURE" : "SUCCESS",
        ...(full && {
          contexts: {
            nodes: failing
              ? [
                  {
                    __typename: "CheckRun",
                    name: "ci",
                    status: "COMPLETED",
                    conclusion: "FAILURE",
                    detailsUrl: "https://ci.example.test/1",
                    completedAt: iso(world.clock),
                  },
                ]
              : [],
          },
        }),
      };

      return json(request, 200, {
        data: {
          ...(full && { viewer: { login: "me" } }),
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: {
              number: 1,
              title: "Feature",
              url: `https://github.com/${repoName}/pull/1`,
              state: world.state,
              updatedAt: iso(
                monday +
                  world.comments.length +
                  world.reviews.length +
                  world.threads.reduce(
                    (all, each) => all + each.comments.length,
                    0,
                  ),
              ),
              merged: world.state === "MERGED",
              mergeable: world.mergeable,
              mergeStateStatus: "CLEAN",
              headRefOid: head,
              headRefName: branch,
              baseRefName: "main",
              isCrossRepository: world.fork !== null,
              maintainerCanModify: true,
              headRepository: headRepositoryOf(world),
              stack: null,
              commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
              ...(full && {
                author: { login: "me" },
                files: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ path: "a.txt" }],
                },
                reviews: {
                  nodes: world.reviews.map((each) => ({
                    id: each.id,
                    author: { login: each.login },
                    authorAssociation: "NONE",
                    state: "CHANGES_REQUESTED",
                    body: each.body,
                    submittedAt: iso(each.at),
                    url: `https://github.com/${repoName}/pull/1#${each.id}`,
                  })),
                },
                reviewThreads: {
                  nodes: world.threads.map((each) => ({
                    id: each.id,
                    isResolved: each.resolved,
                    isOutdated: false,
                    path: "a.txt",
                    line: 1,
                    comments: {
                      nodes: each.comments.map((comment) => ({
                        id: comment.id,
                        author: {
                          login: comment.login,
                          ...(comment.bot && { __typename: "Bot" }),
                        },
                        authorAssociation: "NONE",
                        body: comment.body,
                        createdAt: iso(comment.at),
                        url: `https://github.com/${repoName}/pull/1#${comment.id}`,
                      })),
                    },
                  })),
                },
                comments: {
                  nodes: world.comments.map((each) => ({
                    id: each.id,
                    author: { login: each.login },
                    authorAssociation: "NONE",
                    body: each.body,
                    createdAt: iso(each.at),
                    url: `https://github.com/${repoName}/pull/1#${each.id}`,
                  })),
                },
              }),
            },
          },
        },
      });
    }

    const permission = /\/collaborators\/([^/]+)\/permission$/.exec(path);

    if (permission !== null)
      return world.codeowners === undefined
        ? json(request, 200, {
            permission: permission[1] === "reviewer" ? "write" : "read",
          })
        : json(request, 403, { message: "Must have push access" });

    if (path.endsWith("/contents/.github/CODEOWNERS"))
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(world.codeowners?.text, {
            status: world.codeowners?.status ?? 404,
          }),
        ),
      );

    if (path.endsWith("/notifications") && request.method === "GET")
      return json(
        request,
        200,
        world.notifications.map((each) => ({
          id: each.id,
          repository: { full_name: repoName },
          subject: { title: each.title, type: each.type, url: each.url },
        })),
      );

    const thread = /\/notifications\/threads\/([^/]+)$/.exec(path);

    if (thread !== null && request.method === "PATCH") {
      world.done.push(thread[1] ?? "");

      return json(request, 200, {});
    }

    if (path.endsWith(`/repos/${repoName}/pulls/1`) && request.method === "GET")
      return json(request, 200, {
        node_id: "PR_1",
        number: 1,
        title: "Feature",
        html_url: `https://github.com/${repoName}/pull/1`,
        state: "open",
        draft: world.draft !== null,
        merged: false,
        head: { ref: branch, sha: headOf(world), repo: null },
      });

    if (request.method === "GET") return json(request, 200, []);

    writes.n += 1;

    // What's said on the pull request is on it at the next read, as the viewer's own
    if (path.endsWith("/issues/1/comments")) {
      const id = `own${writes.n}`;

      world.comments.push({
        id,
        login: "me",
        body: textOf(request),
        at: world.clock + 1000,
      });

      return json(request, 201, { node_id: id });
    }

    return json(request, 200, {});
  });

export const githubLayer = (client: HttpClient.HttpClient) =>
  Layer.effect(
    GitHubAccess,
    Effect.gen(function* () {
      const github = yield* GitHub;

      return GitHubAccess.of({
        client: () => Effect.succeed(github),
        asUser: () => Effect.succeed(github),
        token: () => Effect.succeed(Option.none()),
      });
    }),
  ).pipe(
    Layer.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

/** The agent: a session that commits its files on the branch and ends with the row it was told to pick. */
const agentLayer = (probe: Probe, world: World) =>
  Layer.effect(
    AgentRun,
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const work = yield* Work;
      const records = yield* GitHubRecords;
      const fs = yield* FileSystem.FileSystem;

      return AgentRun.of({
        run: (request) =>
          Effect.gen(function* () {
            const current = yield* CurrentRun;
            const ids = [...new Set(request.prompt.match(/ev\d+/g) ?? [])];

            probe.calls += 1;
            probe.active += 1;
            probe.maxActive = Math.max(probe.maxActive, probe.active);

            for (const thread of world.threads)
              thread.heard = thread.comments.length;

            const failed = (message: string) =>
              new StepFailed({ step: "agent", message, transient: false });

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                probe.active -= 1;
              }),
            );

            const worktree = yield* checkouts
              .worktree({
                repo: decodeRepo(repoName),
                ...(request.ref !== undefined && { ref: request.ref }),
                name: "agent",
                run: current.run.id,
              })
              .pipe(Effect.mapError((error) => failed(error.message)));

            probe.prompts.push({
              run: current.run.id,
              ids,
              text: request.prompt,
              ref: request.ref,
              worktree: worktree.path,
              review: request.review === true,
            });

            const files =
              probe.files.length === 0
                ? [{ name: `fix-${probe.calls}.txt`, content: "fix\n" }]
                : probe.files;

            probe.before?.(worktree.path);

            for (const file of files)
              yield* fs
                .writeFileString(`${worktree.path}/${file.name}`, file.content)
                .pipe(Effect.mapError((error) => failed(String(error))));

            if (probe.mid !== "uncommitted")
              yield* checkouts
                .commit(worktree, {
                  message: `Fix ${current.run.id}`,
                  run: current.run.id,
                })
                .pipe(Effect.mapError((error) => failed(error.message)));

            probe.after?.(worktree.path);

            // Its own side and a commit from before it add the same file
            if (probe.mid === "unmerged") {
              const own = sh(worktree.path, ["rev-parse", "HEAD"]).trim();
              const file = `${worktree.path}/${files[0]?.name}`;

              sh(worktree.path, ["checkout", "--quiet", "--detach", "HEAD~1"]);
              yield* fs
                .writeFileString(file, "theirs\n")
                .pipe(Effect.mapError((error) => failed(String(error))));
              sh(worktree.path, ["add", "-A"]);
              sh(worktree.path, ["commit", "--quiet", "-m", "Theirs"]);

              const theirs = sh(worktree.path, ["rev-parse", "HEAD"]).trim();

              sh(worktree.path, ["checkout", "--quiet", "--detach", own]);
              tryGit(worktree.path, ["merge", "--quiet", theirs]);
            }

            if (probe.mid === "leaves")
              yield* fs
                .writeFileString(
                  `${worktree.path}/${files[0]?.name}`,
                  "left uncommitted\n",
                )
                .pipe(Effect.mapError((error) => failed(String(error))));

            if (probe.mid === "workOn" && probe.work !== null) {
              const claimed = yield* work
                .workOn({
                  work: probe.work,
                  repo: decodeRepo(probe.workOnRepo),
                  branch,
                })
                .pipe(Effect.result);

              probe.workOn = Result.isFailure(claimed)
                ? claimed.failure._tag
                : "claimed";
            }

            if (probe.mid === "join")
              world.threads
                .findLast((thread) => !thread.resolved)
                ?.comments.push({
                  id: `late${probe.calls}`,
                  login: "reviewer",
                  body: `ev${900 + probe.calls} wait, not like that`,
                  at: world.clock + 1000,
                });

            if (probe.mid === "stop")
              yield* records
                .shepherdStop({ repo: decodeRepo(repoName), number: 1 })
                .pipe(Effect.ignore);

            if (probe.mid === "fail")
              return yield* failed("The agent fell over");

            if (probe.mid === "outside") {
              const seq = probe.outsiders.length;

              probe.outsiders.push(
                outsidePush(
                  world.root,
                  repoName,
                  branch,
                  `m-${seq}-${probe.calls}.txt`,
                  `${seq}-${probe.calls}`,
                  `outside meanwhile ${seq}`,
                ),
              );
            }

            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            return {
              outcome: {
                outcome: "done",
                summary: "Fixed what came in",
                findings: [],
                outputs: [],
                agent: true,
              },
              text: [
                "Fixed what came in.",
                `Row: ${probe.rowLine ?? rowText[probe.row]}`,
                "Evidence: it ran",
                ...(probe.talk === "" ? [] : [probe.talk]),
              ].join("\n"),
              session: decodeSession("ses_model"),
              worktree,
              ...(probe.review !== null && { review: probe.review }),
            };
          }),
      });
    }),
  );

/** The Inbox: what's sent to a thread is kept in the world, unless it can't be reached. */
const inboxLayer = (world: World) =>
  Layer.succeed(
    Inbox,
    Inbox.of({
      send: (input) =>
        world.inboxDown
          ? Effect.fail(new InboxUnreachable({ message: "No door" }))
          : Effect.sync(() => {
              const thread = "thread" in input ? input.thread : "new";

              world.inbox.push({
                thread,
                body: input.body,
                ...("subject" in input && { subject: input.subject }),
              });

              return {
                thread: InboxThreadId.make(thread),
                message: InboxMessageId.make(`m${world.inbox.length}`),
              };
            }),
      doors: () => Effect.die("unused"),
      setPrimary: () => Effect.die("unused"),
      sendHeld: () => Effect.die("unused"),
      withdraw: () => Effect.die("unused"),
      ingest: () => Effect.die("unused"),
      markHandled: () => Effect.die("unused"),
      report: () => Effect.die("unused"),
      waiting: () => Effect.die("unused"),
      threads: () => Effect.die("unused"),
    }),
  );

const checkLayer = (probe: Probe) =>
  Layer.succeed(
    CheckRunner,
    CheckRunner.of({
      run: () =>
        Effect.succeed({
          passed: !probe.checkFails,
          skipped: false,
          summary: probe.checkFails ? "1 failed" : "ok",
        }),
    }),
  );

/** The worker's config, with a repository's check that always runs. */
export const configFile = {
  settings: {
    shepherd: {
      workRepos: [repoName],
      checks: { [repoName]: "true" },
    },
  },
};

export const makeRuntime = (
  root: string,
  world: World,
  probe: Probe,
  writes: { n: number },
  config: File = configFile,
) => {
  const server = layerSql.pipe(
    Layer.provideMerge(checksLayer),
    Layer.provideMerge(
      Layer.mergeAll(tokensLayer, searchLayer).pipe(
        Layer.provide(recordedHttp(() => ({ status: 404, body: {} }))),
      ),
    ),
    Layer.provideMerge(configLayer()),
    Layer.provideMerge(runsLayer({ now: monday })),
  );

  const checkouts = checkoutsLayer({
    mirrors: `${root}/mirrors`,
    worktrees: `${root}/worktrees`,
    remote: `file://${root}/origins/{repo}.git`,
    author: { name: "Upkeep", email: "upkeep@example.test" },
  }).pipe(
    Layer.provide(
      Layer.succeed(
        GitAuth,
        GitAuth.of({
          token: ({ asUser }) =>
            Effect.succeed(
              asUser === true
                ? Option.some(Redacted.make("user"))
                : Option.none(),
            ),
          coAuthor: () => Effect.sync(() => world.coAuthor),
        }),
      ),
    ),
    Layer.provide(BunServices.layer),
  );

  return ManagedRuntime.make(
    Layer.mergeAll(
      agentLayer(probe, world),
      checkLayer(probe),
      inboxLayer(world),
      githubLayer(newClient(world, writes)),
      runLogLayer(),
      layerOf(config),
    ).pipe(
      Layer.provideMerge(checkouts),
      Layer.provideMerge(BunServices.layer),
      Layer.provideMerge(server),
    ),
  );
};

export type Runtime = ReturnType<typeof makeRuntime>;

export const contextFor = (current: CurrentRun["Service"]): StepContext => ({
  run: current.run.id,
  automation: current.automation,
  coordinator: current.coordinator,
  machine: current.machine,
  bindings: { repo: decodeRepo(repoName), pr: 1 },
  hold: current.hold,
});

export const inputFor = (mode: Mode): StepInput<"shepherd"> => {
  const call = StepCall.cases.shepherd.make({
    mode,
    repo: decodeRepo(repoName),
    pr: 1,
  });

  if (!isBound(call) || !Predicate.isTagged(call, "shepherd"))
    throw new Error("The shepherd step's call didn't bind");

  return call;
};

/** The run a pass is, as the executor hands it to a step. */
export const currentFor = (
  run: string,
  mode: Mode,
  hold: boolean,
  machine = "worker-a",
): CurrentRun["Service"] => {
  const claimed = claimedRun({
    id: run,
    leaseUntil: 0,
    hold,
    steps: [inputFor(mode)],
  });

  return {
    run: claimed,
    step: "shepherd",
    index: 0,
    automation: claimed.automation,
    coordinator: claimed.coordinator,
    machine: decodeMachine(machine),
    fired: claimed.fired,
    bindings: claimed.bindings,
    hold,
    previous: [],
  };
};

/** The pull request's events recorded so far, of every kind. */
export const recordedCount = Effect.gen(function* () {
  const records = yield* GitHubRecords;

  return (yield* records.shepherdEvents({
    repo: decodeRepo(repoName),
    number: 1,
    limit: 500,
  })).length;
});

export const claimsOf = Effect.gen(function* () {
  const work = yield* Work;

  return (yield* work.claims({ repo: decodeRepo(repoName) })).length;
});

/** The fixes waiting on his say. */
export const openHeld = Effect.gen(function* () {
  const held = yield* Held;

  return (yield* held.list({})).filter(
    (each) =>
      each.state === "open" &&
      each.choices.length > 0 &&
      each.title.includes("#1"),
  );
});

/** The origin every trial starts from, built once and copied. */
const template = (() => {
  let made: string | undefined;

  return () => {
    if (made !== undefined) return made;

    made = tempRoot();

    const built = made;

    process.on("exit", () => removeRoot(built));

    seedOrigin(made, repoName);
    outsidePush(made, repoName, branch, "f.txt", "f", "Feature");

    return made;
  };
})();

export interface Env {
  readonly runtime: Runtime;
  readonly world: World;
  readonly probe: Probe;
  readonly seed: string;
  readonly calls: { n: number };
  readonly runs: { n: number };
  readonly counter: { n: number };
  readonly writes: { n: number };
  readonly work: WorkId;
}

/** Runs an effect on the environment's services, its randomness seeded so it replays. */
export const on = <A, E>(
  env: Env,
  effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<Runtime>>,
) =>
  env.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${env.seed}:${env.calls.n++}`)),
  );

/** A fresh environment: `feature` on origin with a commit, handed over to Shepherd as pull request 1, and a piece of work for Work to try to take its branch. */
export const open = async (
  seed: string,
  config: File = configFile,
): Promise<Env> => {
  const root = tempRoot();

  cpSync(`${template()}/origins`, `${root}/origins`, { recursive: true });

  const world = newWorld(root);
  const probe = newProbe();
  const writes = { n: 0 };
  const runtime = makeRuntime(root, world, probe, writes, config);

  const work = await runtime.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const records = yield* GitHubRecords;
      const items = yield* Work;

      yield* fixture.put(
        definition(
          "shepherd",
          [Trigger.cases.ByHand.make({})],
          [StepCall.cases.shepherd.make({ mode: "watch" })],
        ),
      );

      yield* records.shepherdAdd({ repo: decodeRepo(repoName), number: 1 });

      const created = yield* items.create({
        kind: "task",
        title: "Work on the feature",
        stages: ["build"],
        coordinator: decodeCoordinator("general"),
      });

      return created.id;
    }),
  );

  probe.work = work;

  return {
    runtime,
    world,
    probe,
    seed,
    calls: { n: 0 },
    runs: { n: 0 },
    counter: { n: 0 },
    writes,
    work,
  };
};

export const close = async (env: Env) => {
  await env.runtime.dispose();
  removeRoot(env.world.root);
};

/** What a pass came to, or why it threw. */
export interface Passed {
  readonly found: ReadonlyArray<Finding>;
  readonly out: StepOutcome | undefined;
  readonly failure: string | undefined;
}

/** One pass of the step on pull request 1, its run `run_<n>`. */
export const pass = async (
  env: Env,
  mode: Mode,
  options: { readonly hold?: boolean; readonly machine?: string } = {},
): Promise<Passed> => {
  env.runs.n += 1;

  const hold = options.hold ?? false;

  const current = currentFor(`run_${env.runs.n}`, mode, hold, options.machine);

  const exit = await on(
    env,
    Effect.gen(function* () {
      const input = inputFor(mode);
      const context = contextFor(current);
      const found = yield* step.check(input, context);

      return {
        found,
        out:
          found.length === 0
            ? undefined
            : yield* step.act(found, input, context),
      };
    }).pipe(Effect.provideService(CurrentRun, current)),
  );

  return Exit.isSuccess(exit)
    ? { ...exit.value, failure: undefined }
    : {
        found: [],
        out: undefined,
        failure: Cause.pretty(exit.cause).slice(0, 800),
      };
};

/** The `act` of a pass on findings of the test's own making, as a sweep or a watch hands it. */
export const actOn = async (
  env: Env,
  mode: Mode,
  found: ReadonlyArray<Finding>,
): Promise<Passed> => {
  env.runs.n += 1;

  const current = currentFor(`run_${env.runs.n}`, mode, false);

  const exit = await on(
    env,
    step
      .act(found, inputFor(mode), contextFor(current))
      .pipe(Effect.provideService(CurrentRun, current)),
  );

  return Exit.isSuccess(exit)
    ? { found, out: exit.value, failure: undefined }
    : {
        found,
        out: undefined,
        failure: Cause.pretty(exit.cause).slice(0, 800),
      };
};

/** Someone with write access comments on the pull request. */
export const comment = (env: Env, body = "please change this") => {
  env.counter.n += 1;

  env.world.comments.push({
    id: `c${env.counter.n}`,
    login: "reviewer",
    body: `ev${env.counter.n} ${body}`,
    at: env.world.clock + 1000,
  });
};

/** Copilot opens a review thread, which is one that takes a reply. */
export const botThread = (env: Env) => {
  env.counter.n += 1;

  env.world.threads.push({
    id: `T${env.counter.n}`,
    resolved: false,
    comments: [
      {
        id: `tc${env.counter.n}`,
        login: "copilot-pull-request-reviewer",
        bot: true,
        body: `ev${env.counter.n} please change this`,
        at: env.world.clock + 1000,
      },
    ],
  });
};

/** Answers the fix waiting on his say, as the dashboard would. */
export const answer = async (
  env: Env,
  choice: "approve" | "send-back" | "drop",
  text?: string,
) => {
  const exit = await on(
    env,
    Effect.gen(function* () {
      const held = yield* Held;
      const [item] = yield* openHeld;

      if (item === undefined) return "none";

      yield* held.answer({
        held: item.id,
        choice,
        ...(text !== undefined && { text }),
        from: "dashboard",
      });

      return choice;
    }),
  );

  return Exit.isSuccess(exit) ? exit.value : "failed";
};
