/**
 * A draft a bot made on a request for changes is marked ready again, as the
 * user, once everything asked for is dealt with: such a bot leaves it a draft
 * until someone presses Ready for review. A draft a person made is never
 * touched.
 */
import { GitHub, Graphql, PullRequest } from "@timmo001/effect-gh";
import { Service as Held } from "@upkeep/api/held/Service";
import type { RepoSlug } from "@upkeep/api/ids";
import { Clock, Effect, Schedule, Schema } from "effect";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import * as PullRequests from "./PullRequests.ts";
import * as Talk from "./Talk.ts";

export const draftDocument = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      isDraft
      timelineItems(last: 100, itemTypes: [CONVERT_TO_DRAFT_EVENT, READY_FOR_REVIEW_EVENT, PULL_REQUEST_REVIEW]) {
        nodes {
          __typename
          ... on ConvertToDraftEvent { createdAt actor { __typename } }
          ... on ReadyForReviewEvent { createdAt }
          ... on PullRequestReview { state submittedAt }
        }
      }
    }
  }
}
`;

const DraftData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          isDraft: Schema.Boolean,
          timelineItems: Schema.Struct({
            nodes: Schema.Array(
              Schema.Struct({
                __typename: Schema.String,
                createdAt: Schema.optionalKey(Schema.String),
                actor: Schema.optionalKey(
                  Schema.NullOr(Schema.Struct({ __typename: Schema.String })),
                ),
                state: Schema.optionalKey(Schema.String),
                submittedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
              }),
            ),
          }),
        }),
      ),
    }),
  ),
});

/** What on a pull request's timeline says how it came to be a draft. */
export type Moment =
  | { readonly kind: "changes"; readonly at: number }
  | { readonly kind: "draft"; readonly bot: boolean; readonly at: number }
  | { readonly kind: "ready"; readonly at: number };

/** How soon after a request for changes a bot's draft counts as made for it. */
export const straightAfter = 5 * 60_000;

/** The request for changes a draft was made for, or why it isn't one Shepherd marks ready. */
export type Drafted = { readonly round: number } | { readonly why: string };

export const draftedOn = (moments: ReadonlyArray<Moment>): Drafted => {
  const sorted = moments.toSorted((a, b) => a.at - b.at);
  const index = sorted.findLastIndex((moment) => moment.kind === "draft");
  const draft = sorted[index];

  if (draft?.kind !== "draft") return { why: "it was opened as a draft" };

  if (!draft.bot) return { why: "a person made it a draft" };

  const before = sorted
    .slice(0, index)
    .findLast((moment) => moment.kind !== "draft");

  if (before?.kind === "ready")
    return { why: "a bot made it a draft again after it was marked ready" };

  return before !== undefined && draft.at - before.at <= straightAfter
    ? { round: before.at }
    : { why: "a bot made it a draft for something other than a review" };
};

/** What decides whether a draft is marked ready, once its fix is pushed or needed no change. */
export interface Facts {
  readonly drafted: Drafted;
  /** Replies and resolves that didn't work. */
  readonly failed: number;
  /** Threads, reviews and comments from trusted people still to be answered. */
  readonly unanswered: number;
  /** Whether something about it is waiting on the user. */
  readonly waiting: boolean;
  /** GitHub's `mergeable`: MERGEABLE, CONFLICTING or UNKNOWN. */
  readonly mergeable: string;
}

/** Why the draft stays one, or null when it's marked ready. */
export const blocker = (facts: Facts): string | null => {
  if ("why" in facts.drafted) return facts.drafted.why;

  if (facts.failed > 0) return "a reply or resolve didn't go through";

  if (facts.unanswered > 0)
    return `${facts.unanswered} ${facts.unanswered === 1 ? "request is" : "requests are"} still unanswered`;

  if (facts.waiting) return "something about it is waiting on you in Decisions";

  if (facts.mergeable === "CONFLICTING") return "it conflicts with its base";

  return facts.mergeable === "MERGEABLE"
    ? null
    : "GitHub hasn't said yet whether it conflicts with its base";
};

/** What became of a pull request's draft. */
export type Outcome =
  | { readonly state: "not-draft" | "marked" | "refused" | "unread" }
  /** `ours` when the draft is one Shepherd marks ready, and something on it stops that. */
  | {
      readonly state: "stays";
      readonly why: string;
      readonly ours?: true;
    };

/** An outcome in words, or null when it was never a draft. */
export const sentence = (outcome: Outcome) => {
  switch (outcome.state) {
    case "not-draft":
      return null;
    case "marked":
      return "Marked it ready for review.";
    case "stays":
      return `It stays a draft: ${outcome.why}.`;
    case "refused":
      return "GitHub refused to mark it ready for review, so it stays a draft.";
    case "unread":
      return "Couldn't check whether it's a draft, so it wasn't marked ready.";
  }
};

/** Whether it's a draft, and how it came to be one, read as the user. */
export const read = Effect.fnUntraced(function* (repo: string, number: number) {
  const [owner = "", name = ""] = repo.split("/");

  const data = yield* Graphql.query(
    draftDocument,
    { owner, name, number },
    DraftData,
  );

  const pull = data.repository?.pullRequest;

  if (pull === null || pull === undefined)
    return yield* new PullRequests.PullRequestMissing({ repo, number });

  const moments = pull.timelineItems.nodes.flatMap(
    (node): ReadonlyArray<Moment> => {
      switch (node.__typename) {
        case "ConvertToDraftEvent":
          return [
            {
              kind: "draft",
              bot: node.actor?.__typename === "Bot",
              at: Date.parse(node.createdAt ?? ""),
            },
          ];
        case "ReadyForReviewEvent":
          return [{ kind: "ready", at: Date.parse(node.createdAt ?? "") }];
        default:
          return node.state === "CHANGES_REQUESTED"
            ? [{ kind: "changes", at: Date.parse(node.submittedAt ?? "") }]
            : [];
      }
    },
  );

  return { isDraft: pull.isDraft, moments };
});

interface Asked {
  readonly repo: RepoSlug;
  readonly number: number;
  /** The bots trusted besides people with write access. */
  readonly trusted: ReadonlyArray<string>;
  /** The keys of the events answered, by this fix or an earlier one. */
  readonly answered: ReadonlyArray<string>;
  /** The keys of the events still the user's: dropped, not pushed, or no line of the agent's answers them. */
  readonly left: ReadonlyArray<string>;
}

/** What GitHub and Held say of it now, or how it came to stay as it is. */
const gather = Effect.fnUntraced(function* (input: Asked) {
  const { repo, number } = input;
  const held = yield* Held;
  const draft = yield* read(repo, number);

  if (!draft.isDraft) return { state: "not-draft" } satisfies Outcome;

  const drafted = draftedOn(draft.moments);

  // Nothing else is worth reading for a draft that isn't Shepherd's to mark
  if ("why" in drafted)
    return { state: "stays", why: drafted.why } satisfies Outcome;

  const trust = yield* PullRequests.makeTrust(input.trusted);

  // GitHub works out whether it conflicts after a push, and says UNKNOWN meanwhile
  const full = yield* PullRequests.read(repo, number).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("3 seconds"),
      times: 5,
      while: (each) => each.mergeable === "UNKNOWN",
    }),
  );

  const noticed = yield* PullRequests.eventsOf(
    repo,
    full,
    drafted.round,
    trust,
    yield* Clock.currentTimeMillis,
  );

  const answered = new Set(input.answered);
  const left = new Set(input.left);

  const leftThreads = new Set(
    input.left.flatMap((key) => Talk.threadOf(key) ?? []),
  );

  // A thread says on GitHub whether it's answered; a review or comment only in
  // what Shepherd took up. A review with no words of its own asks nothing
  // beyond its threads
  const unanswered = noticed.filter((event) =>
    event.kind === "thread"
      ? // One left open on someone counts, whether or not they're trusted
        event.trusted || leftThreads.has(Talk.threadOf(event.key) ?? "")
      : event.trusted &&
        (event.kind === "comment" ||
          (event.kind === "review" && event.asked?.body.trim() !== "")) &&
        (!answered.has(event.key) || left.has(event.key)),
  );

  const waiting = (yield* held.list({ states: ["open"] })).some(
    (item) =>
      item.about.repo === repo &&
      item.about.number === number &&
      item.choices.length > 0,
  );

  return {
    state: "drafted",
    drafted,
    unanswered,
    waiting,
    mergeable: full.mergeable,
  } as const;
});

/**
 * Whether approving a fix about to be held will mark the pull request ready, as
 * far as can be known now: its resolves and replies go through and its push lands.
 */
export const foresee = Effect.fnUntraced(function* (
  input: Asked & {
    /** The keys of the threads approving it resolves, or replies to and is let. */
    readonly answering: ReadonlyArray<string>;
    /** Whether the fix brings the branch up to its base. */
    readonly mends: boolean;
  },
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const user = yield* access.asUser();
  const answering = new Set(input.answering);

  return yield* gather(input).pipe(
    Effect.map(
      (found) =>
        found.state === "drafted" &&
        blocker({
          drafted: found.drafted,
          failed: 0,
          unanswered: found.unanswered.filter(
            (event) => !answering.has(event.key),
          ).length,
          waiting: found.waiting,
          mergeable:
            input.mends || found.mergeable !== "CONFLICTING"
              ? "MERGEABLE"
              : found.mergeable,
        }) === null,
    ),
    Effect.provideService(GitHub, user),
    Effect.catchCause((cause) =>
      runLog
        .warn(
          `Couldn't check whether ${input.repo}#${input.number} is a draft: ${String(cause)}`,
        )
        .pipe(Effect.as(false)),
    ),
  );
});

/**
 * Mark the pull request ready if it's a draft a bot made on a request for
 * changes and nothing asked for is left. Never fails: the fix is done either
 * way, and the outcome says what stopped it.
 */
export const settle = Effect.fnUntraced(function* (
  input: Asked & { readonly failed: number },
) {
  const { repo, number } = input;
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const user = yield* access.asUser();
  const pr = `${repo}#${number}`;

  const look = Effect.gen(function* () {
    const found = yield* gather(input);

    if (found.state !== "drafted") return found;

    const why = blocker({
      drafted: found.drafted,
      failed: input.failed,
      unanswered: found.unanswered.length,
      waiting: found.waiting,
      mergeable: found.mergeable,
    });

    if (why !== null)
      return { state: "stays", why, ours: true } satisfies Outcome;

    return yield* PullRequest.ready(number, { repository: repo }).pipe(
      Effect.as({ state: "marked" } satisfies Outcome),
      Effect.catchCause((cause) =>
        runLog
          .warn(`GitHub wouldn't mark ${pr} ready: ${String(cause)}`)
          .pipe(Effect.as({ state: "refused" } satisfies Outcome)),
      ),
    );
  });

  const outcome: Outcome = yield* look.pipe(
    Effect.provideService(GitHub, user),
    Effect.catchCause((cause) =>
      runLog
        .warn(`Couldn't check whether ${pr} is a draft: ${String(cause)}`)
        .pipe(Effect.as({ state: "unread" } satisfies Outcome)),
    ),
  );

  const said = sentence(outcome);

  if (said !== null) yield* runLog.info(`${pr}: ${said}`);

  return outcome;
});
