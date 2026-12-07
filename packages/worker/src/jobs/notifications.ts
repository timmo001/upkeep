/**
 * The notifications job: dismiss unread GitHub notifications for dependency
 * updates that have merged, since GitHub can't switch them off, in the
 * repositories tracked for it, and anywhere those that only tell of bots and
 * you since you last read them, such as Copilot reviewing your pull request
 * after every push. Each run logs what it dismissed and what it couldn't
 * check, and anything else is left unread for a person.
 */
import { Api, Graphql } from "@timmo001/effect-gh";
import { Catalogue } from "@upkeep/api";
import { Effect, Schema } from "effect";
import { pretty } from "../Failure";
import { summary, trackedFor } from "../Reporter";
import * as RunLog from "../RunLog";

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
  merged: Schema.Boolean,
  draft: Schema.Boolean,
  user: Schema.Struct({ login: Schema.String }),
  head: Schema.Struct({ ref: Schema.String }),
});

const bots = new Set(["renovate[bot]", "dependabot[bot]", "renovate"]);

/**
 * Whether a pull request is a merged dependency update: opened by Renovate or
 * Dependabot, or from one of their branches, but not Renovate's onboarding.
 */
export const settled = (pr: typeof PullRequest.Type) =>
  pr.merged &&
  !pr.draft &&
  pr.head.ref !== "renovate/configure" &&
  (bots.has(pr.user.login.toLowerCase()) ||
    pr.head.ref.startsWith("renovate/") ||
    pr.head.ref.startsWith("dependabot/"));

const label = (thread: Thread) =>
  `${thread.repository.full_name}: ${thread.subject.title}`;

const Actor = Schema.NullOr(
  Schema.Struct({ __typename: Schema.String, login: Schema.String }),
);

/** One thing on a pull request's timeline, with who did it. */
const Item = Schema.Struct({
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

export interface Item extends Schema.Schema.Type<typeof Item> {}

/** What happened on a pull request since a time, and who you are. */
const Since = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  resource: Schema.NullOr(
    Schema.Struct({
      timelineItems: Schema.optionalKey(
        Schema.Struct({ nodes: Schema.Array(Schema.NullOr(Item)) }),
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

/** Whether an account is a bot, such as Copilot's reviewer or a CI app. */
const isBot = (actor: typeof Actor.Type) =>
  actor !== null &&
  (actor.__typename === "Bot" ||
    /\[bot\]$/i.test(actor.login) ||
    /^copilot/i.test(actor.login));

/**
 * Whether everything in `items` was done by a bot or by `you`, so nothing in
 * it asks anything of a person. Any other kind of item, or one by someone
 * else, counts as a person's. With no items, there's nothing to tell.
 */
export const onlyBotsOrYou = (items: ReadonlyArray<Item>, you: string) =>
  items.length > 0 &&
  items.every((item) => {
    const mine = (login: string | undefined) =>
      login !== undefined && login.toLowerCase() === you.toLowerCase();

    switch (item.__typename) {
      case "IssueComment":
      case "PullRequestReview":
        return (
          item.author != null && (isBot(item.author) || mine(item.author.login))
        );
      case "HeadRefForcePushedEvent":
      case "BaseRefForcePushedEvent":
      case "ReviewRequestedEvent":
      case "LabeledEvent":
      case "UnlabeledEvent":
        return (
          item.actor != null && (isBot(item.actor) || mine(item.actor.login))
        );
      case "PullRequestCommit":
        return mine(item.commit?.author?.user?.login);
      default:
        return false;
    }
  });

/**
 * Notifications that ask something of you, which no bot's activity clears:
 * a mention of you, a review asked of you, or an assignment.
 */
const personal = new Set(["mention", "review_requested", "assign"]);

/**
 * Whether a thread only notifies of bots and you since you last read it,
 * such as Copilot reviewing your pull request again after each push.
 */
const botsOnly = Effect.fnUntraced(function* (thread: Thread, url: string) {
  if (personal.has(thread.reason)) return false;

  const { viewer, resource } = yield* Graphql.query(
    sinceDocument,
    {
      url: url
        .replace("https://api.github.com/repos/", "https://github.com/")
        .replace(/\/pulls\/(\d+)$/, "/pull/$1"),
      since: thread.last_read_at,
    },
    Since,
  );

  const items = (resource?.timelineItems?.nodes ?? []).flatMap((item) =>
    item === null ? [] : [item],
  );

  return onlyBotsOrYou(items, viewer.login);
});

/**
 * Dismiss one thread when its pull request is a merged dependency update, or
 * when only bots and you have been on it since you last read it. The thread
 * is read again just before, and left when it has changed since, so a new
 * comment is never dismissed with it.
 */
const review = Effect.fnUntraced(function* (
  thread: Thread,
  dependencies: boolean,
) {
  const url = thread.subject.url ?? "";
  const prefix = "https://api.github.com/";

  if (!url.startsWith(`${prefix}repos/${thread.repository.full_name}/pulls/`))
    return "left" as const;

  const pr = yield* Api.json(
    { endpoint: url.slice(prefix.length), method: "GET" },
    PullRequest,
  );

  const why =
    dependencies && settled(pr)
      ? "a merged dependency update"
      : (yield* botsOnly(thread, url))
        ? "only bots and you since you last read it"
        : null;

  if (why === null) return "left" as const;

  const endpoint = `notifications/threads/${thread.id}`;
  const current = yield* Api.json({ endpoint, method: "GET" }, Thread);

  if (!current.unread || current.updated_at !== thread.updated_at) {
    yield* RunLog.info(`${label(thread)}: changed since, so left`);

    return "left" as const;
  }

  yield* Api.empty({ endpoint, method: "DELETE" });
  yield* RunLog.info(`${label(thread)}: dismissed, as ${why}`);

  return "dismissed" as const;
});

class NotificationsUnchecked extends Schema.TaggedError<NotificationsUnchecked>()(
  "NotificationsUnchecked",
  { count: Schema.Number },
) {
  override get message() {
    return `Couldn't check ${this.count} notification${this.count === 1 ? "" : "s"}`;
  }
}

/**
 * Review every unread pull request notification: dependency updates in the
 * repositories tracked for it, and bots' activity anywhere. One that can't
 * be checked is logged and the rest carry on; the run fails at the end,
 * counting them.
 */
export const notifications = Effect.fnUntraced(function* () {
  const tracked = yield* trackedFor(Catalogue.notifications.id);

  const pages = yield* Api.pages(
    { endpoint: "notifications", method: "GET", query: { per_page: 100 } },
    Schema.Array(Thread),
  );

  const threads = pages
    .flat()
    .filter((thread) => thread.unread && thread.subject.type === "PullRequest");

  let dismissed = 0;
  let unchecked = 0;

  for (const thread of threads) {
    const outcome = yield* review(
      thread,
      tracked(thread.repository.full_name),
    ).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`${label(thread)}: couldn't check: ${pretty(cause)}`).pipe(
          Effect.as("unchecked" as const),
        ),
      ),
    );

    if (outcome === "dismissed") dismissed += 1;

    if (outcome === "unchecked") unchecked += 1;
  }

  yield* summary(
    `Dismissed ${dismissed} of ${threads.length} unread pull request notifications${unchecked > 0 ? `, ${unchecked} couldn't be checked` : ""}`,
  );

  if (unchecked > 0)
    return yield* new NotificationsUnchecked({ count: unchecked });
});
