/**
 * The command job: do one thing the server asked for on demand, such as mark
 * a GitHub notification read from the Attention page, read an item's page
 * for it, review, comment on or merge an item as you, start an agent on
 * an item there, on a Catch up section, to prepare a release or to make a
 * change across repositories, open an
 * agent's session, have a
 * session ask you in the Plannotator Inbox, change the schedules on an
 * agent's session, or merge one of Shepherd's pull requests. Each run carries its
 * command; a run without one, such as from the run button, has nothing to do.
 */
import { Api, PullRequest } from "@timmo001/effect-gh";
import type { Domain } from "@upkeep/api";
import { Effect, Schema } from "effect";
import { pretty, reason } from "../Failure";
import { summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Schedules from "../Schedules";
import * as PullRequests from "../shepherd/PullRequests";
import { skipped } from "../Worker";
import { attentionDetail } from "./attention-detail";
import {
  askInbox,
  catchUpAgent,
  changeAgent,
  launch,
  plannotatorReview,
  releaseAgent,
  resume,
} from "./launch";

export const command = Effect.fnUntraced(function* (
  command: Domain.Command | null,
) {
  if (command === null) {
    yield* RunLog.info("No command to run");

    return skipped;
  }

  switch (command.kind) {
    case "mark-read": {
      yield* Api.empty({
        endpoint: `notifications/threads/${command.thread}`,
        method: "PATCH",
      });
      yield* summary(`Marked notification ${command.thread} read`);

      return;
    }

    case "attention-detail":
      return yield* attentionDetail(command);

    case "review":
      return yield* review(command);

    case "plannotator-review":
      return yield* plannotatorReview(command);

    case "comment":
      return yield* comment(command);

    case "merge":
      return yield* merge(command);

    case "start-agent":
      return yield* launch(command);

    case "open-session":
      return yield* resume(command);

    case "ask-inbox":
      return yield* askInbox(command);

    case "release-agent":
      return yield* releaseAgent(command);

    case "catch-up-agent":
      return yield* catchUpAgent(command);

    case "change-agent":
      return yield* changeAgent(command);

    case "schedule-pause":
    case "schedule-resume":
    case "schedule-delete":
    case "schedule-add":
      return yield* Schedules.change(command);

    case "shepherd-merge":
      return yield* shepherdMerge(command);
  }
});

/** What GitHub says of a pull request that can be merged now. */
const mergeableNow = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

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

class NotMerged extends Schema.TaggedError<NotMerged>()("NotMerged", {
  message: Schema.String,
}) {}

/** How long a merge is waited on before it's left to finish by itself. */
const mergeWaits = 20;

/**
 * Merge a pull request now through GitHub's asynchronous merge, the only way
 * a stacked one merges, with the ones below it. It joins the merge queue
 * where the branch has one. GitHub's answer is waited on for up to a minute:
 * merged, queued, or failed with why, which fails with `NotMerged`.
 */
const mergeNow = Effect.fnUntraced(function* (
  repo: string,
  number: number,
  method: "squash" | "merge" | "rebase",
) {
  const endpoint = `repos/${repo}/pulls/${number}/merge-async`;

  let result = yield* Api.json(
    {
      endpoint,
      method: "PUT",
      body: { merge_method: method, merge_action: "default" },
    },
    AsyncMerge,
  );

  const uuid = result.details?.uuid ?? null;

  for (let wait = 0; result.status === "pending" && uuid !== null; wait += 1) {
    if (wait >= mergeWaits) return "pending" as const;

    yield* Effect.sleep("3 seconds");
    result = yield* Api.json(
      { endpoint: `${endpoint}/${uuid}`, method: "GET" },
      AsyncMerge,
    );
  }

  if (result.status === "merged" || result.status === "enqueued")
    return result.status;

  return yield* new NotMerged({
    message: result.details?.message ?? `GitHub said ${result.status}`,
  });
});

/** How a merge's outcome reads in a run's summary. */
const mergedWords = {
  merged: "merged",
  enqueued: "queued it to merge",
  pending: "asked GitHub to merge it, which is still going",
} as const;

/**
 * Merge a pull request the way given when it's ready, else turn on
 * auto-merge so it merges once its checks and reviews allow.
 */
const mergePull = Effect.fnUntraced(function* (
  repo: string,
  number: number,
  method: "squash" | "merge" | "rebase",
) {
  const name = `${repo}#${number}`;
  const glance = yield* PullRequests.glance(repo, number);

  if (glance.state !== "OPEN") {
    yield* summary(`${name} is already ${glance.state.toLowerCase()}`);

    return;
  }

  const now = mergeableNow.has(glance.mergeState);

  yield* RunLog.info(
    `${name} is ${glance.mergeState.toLowerCase()}, so it's ${now ? "merged now" : "set to merge once it's ready"}`,
  );

  if (!now) {
    yield* PullRequest.merge(number, { repository: repo, method, auto: true });

    return yield* summary(`Turned on auto-merge for ${name}`);
  }

  const outcome = yield* mergeNow(repo, number, method);

  yield* summary(`${name}: ${mergedWords[outcome]}`);
});

/** Squash-merge one of Shepherd's pull requests, now or once it's ready. */
const shepherdMerge = (
  command: Extract<Domain.Command, { readonly kind: "shepherd-merge" }>,
) => mergePull(command.repo, command.number, "squash");

class NotAnItem extends Schema.TaggedError<NotAnItem>()("NotAnItem", {
  url: Schema.String,
}) {
  override get message() {
    return `${this.url} isn't a GitHub pull request or issue`;
  }
}

/** A pull request's or issue's repository and number, from its page. */
const itemOf = (url: string) => {
  const [, repo, number] =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)$/.exec(
      url,
    ) ?? [];

  return repo === undefined || number === undefined
    ? Effect.fail(new NotAnItem({ url }))
    : Effect.succeed({ repo, number: Number(number) });
};

/** How a review reads in a run's summary. */
const reviewed = {
  approve: "Approved",
  "request-changes": "Asked for changes on",
  comment: "Reviewed",
} as const;

/**
 * Review a pull request as you, from its Attention page. An approval that
 * asks to merge then merges it, only if GitHub lets it now: one it won't
 * merge yet stays approved, with why, and no auto-merge is turned on.
 */
const review = Effect.fnUntraced(function* (
  command: Extract<Domain.Command, { readonly kind: "review" }>,
) {
  const { repo, number } = yield* itemOf(command.url);
  const name = `${repo}#${number}`;

  yield* PullRequest.review(
    number,
    command.body === null
      ? { repository: repo, event: command.event }
      : { repository: repo, event: command.event, body: command.body },
  );

  if (command.event !== "approve" || command.merge === undefined)
    return yield* summary(`${reviewed[command.event]} ${name}`);

  const merged = yield* mergeNow(repo, number, command.merge).pipe(
    Effect.map((outcome) => ({ ok: true as const, outcome })),
    Effect.catchCause((cause) =>
      RunLog.warn(`GitHub won't merge ${name} yet: ${pretty(cause)}`).pipe(
        Effect.as({ ok: false as const, why: reason(cause) }),
      ),
    ),
  );

  yield* summary(
    merged.ok
      ? `Approved ${name} and ${mergedWords[merged.outcome]}`
      : `Approved ${name}; it couldn't be merged yet: ${merged.why}`,
  );
});

/** Comment on a pull request or issue as you, from its Attention page. */
const comment = Effect.fnUntraced(function* (
  command: Extract<Domain.Command, { readonly kind: "comment" }>,
) {
  const { repo, number } = yield* itemOf(command.url);

  yield* Api.empty({
    endpoint: `repos/${repo}/issues/${number}/comments`,
    method: "POST",
    body: { body: command.body },
  });
  yield* summary(`Commented on ${repo}#${number}`);
});

/** Merge a pull request as you, from its Attention page. */
const merge = Effect.fnUntraced(function* (
  command: Extract<Domain.Command, { readonly kind: "merge" }>,
) {
  const { repo, number } = yield* itemOf(command.url);

  return yield* mergePull(repo, number, command.method);
});
