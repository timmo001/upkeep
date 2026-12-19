/**
 * The `notifications` step: his GitHub notifications, as him and never as the
 * App. `check` reads the unread threads since its cursor (`If-Modified-Since`,
 * so nothing new costs no rate limit) and finds one for each the rules settle
 * (`rules.ts`): merged dependency updates and threads only bots and he have
 * been on are dismissed, any other merged pull request is marked read, and
 * the rest is left for him. `act` applies them, logs each merged pull request
 * marked read, and moves the cursor.
 */
import { GitHub, Api, Graphql, type GitHubError } from "@timmo001/effect-gh";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Option, Predicate, Schema } from "effect";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { Tracked } from "../../runtime/Tracked.ts";
import { type Action, type Item, rule } from "./rules.ts";

const failure = (error: GitHubError) => githubFailure("notifications", error);

const failed = (message: string) =>
  new StepFailed({ step: "notifications", message, transient: false });

const Thread = Schema.Struct({
  id: Schema.String,
  unread: Schema.Boolean,
  reason: Schema.String,
  updated_at: Schema.String,
  last_read_at: Schema.NullOr(Schema.String),
  subject: Schema.Struct({
    title: Schema.String,
    url: Schema.NullOr(Schema.String),
    type: Schema.String,
  }),
  repository: Schema.Struct({ full_name: Schema.String }),
});

type Thread = typeof Thread.Type;

const PullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  merged: Schema.Boolean,
  draft: Schema.Boolean,
  user: Schema.Struct({ login: Schema.String }),
  head: Schema.Struct({ ref: Schema.String }),
});

const Actor = Schema.NullOr(
  Schema.Struct({ __typename: Schema.String, login: Schema.String }),
);

const Timeline = Schema.Struct({
  __typename: Schema.String,
  author: Schema.optionalKey(Actor),
  actor: Schema.optionalKey(Actor),
  commit: Schema.optionalKey(
    Schema.Struct({
      author: Schema.NullOr(
        Schema.Struct({
          user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
        }),
      ),
    }),
  ),
});

const Since = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  resource: Schema.NullOr(
    Schema.Struct({
      timelineItems: Schema.optionalKey(
        Schema.Struct({ nodes: Schema.Array(Schema.NullOr(Timeline)) }),
      ),
    }),
  ),
});

const sinceDocument = `
query ($url: URI!, $since: DateTime) {
  viewer { login }
  resource(url: $url) {
    ... on PullRequest {
      timelineItems(since: $since, last: 50) {
        nodes {
          __typename
          ... on IssueComment { author { __typename login } }
          ... on PullRequestReview { author { __typename login } }
          ... on PullRequestCommit { commit { author { user { login } } } }
          ... on HeadRefForcePushedEvent { actor { __typename login } }
          ... on BaseRefForcePushedEvent { actor { __typename login } }
          ... on ReviewRequestedEvent { actor { __typename login } }
          ... on LabeledEvent { actor { __typename login } }
          ... on UnlabeledEvent { actor { __typename login } }
        }
      }
    }
  }
}
`;

/** Where the next read of the notifications starts. */
const Cursor = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

type Cursor = typeof Cursor.Type;

const cursorKey = "since";

/** What `check` found about a thread, for `act` to apply. */
const Data = Schema.Struct({
  thread: Schema.String,
  updatedAt: Schema.String,
  action: Schema.Literals(["dismiss", "mark-read"]),
  why: Schema.String,
  repo: Schema.String,
  title: Schema.String,
  number: Schema.Int,
  url: Schema.String,
  merged: Schema.Boolean,
  /** Where the next read starts, once these are all applied. */
  next: Cursor,
});

type Data = typeof Data.Type;

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);

const apiPrefix = "https://api.github.com/";

const isRepo = Schema.is(RepoSlug);

/** GitHub sends no more than 50 notifications a page, whatever is asked for. */
const pageSize = 50;

const label = (thread: Thread) =>
  `${thread.repository.full_name}: ${thread.subject.title}`;

export const check = Effect.fn("notifications.check")(function* (
  _input: StepInput<"notifications">,
  context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const tracked = yield* Tracked;
  const client = yield* access.asUser();

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const before = Option.getOrElse(
    yield* state.get(cursorKey, Cursor),
    (): Cursor => ({}),
  );

  const first = yield* read(
    Api.conditional(
      {
        endpoint: "notifications",
        query: { per_page: pageSize },
      },
      Schema.Array(Thread),
      before,
    ),
  );

  if (Predicate.isTagged(first, "NotModified")) return [];

  const next: Cursor = first.validators;

  const listed =
    first.value.length < pageSize
      ? first.value
      : (yield* read(
          Api.pages(
            {
              endpoint: "notifications",
              method: "GET",
              query: { per_page: pageSize },
            },
            Schema.Array(Thread),
          ),
        )).flat();

  const threads = listed.filter(
    (thread) => thread.subject.type === "PullRequest" && thread.unread,
  );

  const repos = new Set(
    (yield* tracked.repos()).map((repo) => repo.toLowerCase()),
  );

  const findings: Array<Finding> = [];

  for (const thread of threads) {
    const url = thread.subject.url ?? "";

    if (
      !url.startsWith(`${apiPrefix}repos/${thread.repository.full_name}/pulls/`)
    )
      continue;

    const pr = yield* read(
      Api.json(
        { endpoint: url.slice(apiPrefix.length), method: "GET" },
        PullRequest,
      ),
    );

    const timeline = yield* read(
      Graphql.query(
        sinceDocument,
        {
          url: url
            .replace(apiPrefix + "repos/", "https://github.com/")
            .replace(/\/pulls\/(\d+)$/, "/pull/$1"),
          since: thread.last_read_at,
        },
        Since,
      ),
    );

    const items: ReadonlyArray<Item> = (
      timeline.resource?.timelineItems?.nodes ?? []
    ).flatMap((item) => (item === null ? [] : [item]));

    const verdict = rule({
      reason: thread.reason,
      unread: thread.unread,
      pull: {
        merged: pr.merged,
        draft: pr.draft,
        author: pr.user.login,
        branch: pr.head.ref,
      },
      tracked: repos.has(thread.repository.full_name.toLowerCase()),
      items,
      you: timeline.viewer.login,
    });

    if (verdict === undefined) continue;

    findings.push({
      key: `notification:${thread.id}:${thread.updated_at}`,
      kind: verdict.action,
      summary: `${label(thread)}: ${verdict.action === "dismiss" ? "dismiss" : "mark read"}, ${verdict.why}`,
      ...(isRepo(thread.repository.full_name) && {
        repo: thread.repository.full_name,
      }),
      data: encodeData({
        thread: thread.id,
        updatedAt: thread.updated_at,
        action: verdict.action,
        why: verdict.why,
        repo: thread.repository.full_name,
        title: pr.title,
        number: pr.number,
        url: pr.html_url,
        merged: pr.merged,
        next,
      }),
    });
  }

  if (findings.length === 0) {
    if (!context.hold) yield* state.set(cursorKey, Cursor, next);

    yield* runLog.info(
      `${threads.length} unread pull request notifications, none to settle`,
    );
  }

  return findings;
});

const decoded = (findings: ReadonlyArray<Finding>) =>
  findings.flatMap((finding) => {
    const data = decodeData(finding.data);

    return Option.isSome(data) ? [data.value] : [];
  });

export const act = Effect.fn("notifications.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"notifications">,
  context: StepContext,
) {
  const state = yield* StepState;
  const runLog = yield* RunLog;
  const items = decoded(findings);

  if (items.length !== findings.length)
    return yield* failed(
      "The notifications check left a finding it can't read",
    );

  if (context.hold) {
    const held = yield* Held;
    const title = "Notifications to settle";
    const summary = findings.map((finding) => finding.summary).join("\n");

    const item = yield* held.hold({
      key: `${context.run}:notifications`,
      kind: "output",
      coordinator: context.coordinator,
      title,
      summary,
      choices: [],
      about: { run: context.run, subject: "notifications" },
    });

    return {
      outcome: "held",
      summary: `Held ${findings.length} notification changes`,
      findings,
      outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
      agent: false,
    } satisfies StepOutcome;
  }

  const access = yield* GitHubAccess;
  const log = yield* Log;
  const coordinators = yield* Coordinators;
  const client = yield* access.asUser();

  const write = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const counts: Record<Action, number> = { dismiss: 0, "mark-read": 0 };
  let left = 0;

  for (const item of items) {
    const endpoint = `notifications/threads/${item.thread}`;

    const current = yield* write(Api.json({ endpoint, method: "GET" }, Thread));

    if (current.updated_at !== item.updatedAt) {
      left += 1;
      yield* runLog.info(`${item.repo}#${item.number}: changed since, so left`);

      continue;
    }

    // Read first, so its last read moves past it and a later read leaves it until something new comes
    yield* write(Api.empty({ endpoint, method: "PATCH" }));

    if (item.action === "dismiss")
      yield* write(Api.empty({ endpoint, method: "DELETE" }));

    counts[item.action] += 1;

    yield* runLog.info(
      `${item.repo}#${item.number}: ${item.action === "dismiss" ? "dismissed" : "marked read"}, as ${item.why}`,
    );

    if (item.action === "mark-read" && item.merged) {
      const routed = isRepo(item.repo)
        ? yield* coordinators.route({ repo: item.repo })
        : yield* coordinators.route({});

      yield* log.append({
        key: `${context.run}:notifications:${item.thread}`,
        kind: "run",
        text: `${item.repo}#${item.number} merged: ${item.title}`,
        notable: false,
        level: "info",
        coordinator: routed.coordinator,
        run: context.run,
        automation: context.automation,
      });
    }
  }

  const next = items[0]?.next;

  if (next !== undefined) yield* state.set(cursorKey, Cursor, next);

  return {
    outcome: "done",
    summary: `Dismissed ${counts.dismiss}, marked ${counts["mark-read"]} read${left > 0 ? `, left ${left} that changed` : ""}`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "notifications",
  | Coordinators
  | CurrentRun
  | GitHubAccess
  | Held
  | Log
  | RunLog
  | StepState
  | Tracked
>({ id: "notifications", check, act });
