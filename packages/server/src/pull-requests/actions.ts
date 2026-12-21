/**
 * What the sheet does to a pull request as the user: review it, merge it,
 * comment and mark its notification read. Each is one GitHub call or a few,
 * on the client for the user's token, and none runs unless asked: approving
 * never merges on its own account, and a merge that GitHub says isn't ready
 * turns on auto-merge only when it's the plain Merge that was asked for.
 */
import type { GitHub, GitHubError } from "@timmo001/effect-gh";
import type { MergeMethod, MergeOutcome } from "@upkeep/api/pull-requests";
import { Duration, Effect, Schema } from "effect";

type Client = GitHub["Service"];

/** GitHub won't do what was asked, and why. */
export class ActionRefused extends Schema.TaggedError<ActionRefused>()(
  "ActionRefused",
  { message: Schema.String },
) {}

/** What GitHub says of a pull request that can be merged now. */
const mergeableNow = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

/** How long a merge is waited on before it's left to finish by itself. */
export const mergeWaits = 20;

export const mergeWait = Duration.seconds(3);

const AsyncMerge = Schema.Struct({
  status: Schema.String,
  details: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        message: Schema.optionalKey(Schema.NullOr(Schema.String)),
        uuid: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

/**
 * Merges a pull request now through GitHub's asynchronous merge, which is how
 * a stacked one merges, with the ones below it, and it joins the merge queue
 * where the branch has one. GitHub's answer is waited on for up to a minute:
 * merged, queued, or failed with why, which fails with `ActionRefused`.
 */
export const mergeNow = Effect.fn("PullRequests.mergeNow")(function* (
  client: Client,
  repo: string,
  number: number,
  method: MergeMethod,
): Effect.fn.Return<
  Extract<MergeOutcome, "merged" | "enqueued" | "pending">,
  GitHubError | ActionRefused
> {
  const endpoint = `repos/${repo}/pulls/${number}/merge-async`;

  let result = yield* client.rest(
    {
      method: "PUT",
      endpoint,
      body: { merge_method: method, merge_action: "default" },
    },
    AsyncMerge,
  );

  const uuid = result.details?.uuid ?? null;

  for (let wait = 0; result.status === "pending" && uuid !== null; wait += 1) {
    if (wait >= mergeWaits) return "pending" as const;

    yield* Effect.sleep(mergeWait);

    result = yield* client.rest(
      { method: "GET", endpoint: `${endpoint}/${uuid}` },
      AsyncMerge,
    );
  }

  if (result.status === "merged" || result.status === "enqueued")
    return result.status;

  return yield* new ActionRefused({
    message: result.details?.message ?? `GitHub said ${result.status}`,
  });
});

const Glance = Schema.Struct({
  resource: Schema.NullOr(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      state: Schema.optionalKey(Schema.String),
      mergeStateStatus: Schema.optionalKey(Schema.String),
    }),
  ),
});

const glanceDocument = `
query ($url: URI!) {
  resource(url: $url) { ... on PullRequest { id state mergeStateStatus } }
}
`;

const autoMergeDocument = `
mutation ($id: ID!, $method: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) {
    pullRequest { number }
  }
}
`;

const methods = {
  squash: "SQUASH",
  merge: "MERGE",
  rebase: "REBASE",
} as const;

/**
 * The plain Merge: now when GitHub says the pull request is ready, else
 * auto-merge, so it merges once its checks and reviews allow, through the
 * merge queue where its repository has one.
 */
export const merge = Effect.fn("PullRequests.merge")(function* (
  client: Client,
  input: {
    readonly url: string;
    readonly repo: string;
    readonly number: number;
    readonly method: MergeMethod;
  },
): Effect.fn.Return<
  { readonly outcome: MergeOutcome | "closed"; readonly state: string },
  GitHubError | ActionRefused
> {
  const { resource } = yield* client.graphql(
    glanceDocument,
    { url: input.url },
    Glance,
  );

  if (resource?.id === undefined || resource.state === undefined)
    return yield* new ActionRefused({
      message: `${input.url} isn't a pull request GitHub can merge`,
    });

  if (resource.state !== "OPEN")
    return { outcome: "closed" as const, state: resource.state };

  if (mergeableNow.has(resource.mergeStateStatus ?? "")) {
    const outcome = yield* mergeNow(
      client,
      input.repo,
      input.number,
      input.method,
    );

    return { outcome, state: resource.state };
  }

  yield* client.graphql(
    autoMergeDocument,
    { id: resource.id, method: methods[input.method] },
    Schema.Unknown,
  );

  return { outcome: "auto-merge" as const, state: resource.state };
});

const events = {
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
  comment: "COMMENT",
} as const;

/** Reviews a pull request as the user. */
export const review = (
  client: Client,
  input: {
    readonly repo: string;
    readonly number: number;
    readonly event: keyof typeof events;
    readonly body: string | null;
  },
) =>
  client.send({
    method: "POST",
    endpoint: `repos/${input.repo}/pulls/${input.number}/reviews`,
    body:
      input.body === null || input.body === ""
        ? { event: events[input.event] }
        : { event: events[input.event], body: input.body },
  });

/** Comments on a pull request or issue as the user. */
export const comment = (
  client: Client,
  input: {
    readonly repo: string;
    readonly number: number;
    readonly body: string;
  },
) =>
  client.send({
    method: "POST",
    endpoint: `repos/${input.repo}/issues/${input.number}/comments`,
    body: { body: input.body },
  });

/** Marks a notification thread read. */
export const markRead = (client: Client, thread: string) =>
  client.send({
    method: "PATCH",
    endpoint: `notifications/threads/${thread}`,
  });
