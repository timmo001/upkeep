/**
 * The notifications job: dismiss GitHub notifications for dependency
 * updates that have merged, since GitHub can't switch them off, in the
 * repositories tracked for it; anywhere, mark read those of pull requests
 * that merged, keeping them on GitHub so you can see what went in, and tell
 * you in the Plannotator Inbox which; and dismiss those that only tell of
 * bots and you since you last read them, such as Copilot reviewing your pull
 * request after every push. Each run logs what it settled and what it
 * couldn't check, and anything else is left for a person.
 */
import { Api, Graphql } from "@timmo001/effect-gh";
import { Catalogue } from "@upkeep/api";
import { Clock, Effect, Schema } from "effect";
import { pretty } from "../Failure";
import * as InboxTell from "../InboxTell";
import { Reporter, summary, trackedFor } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";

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
  user: Schema.Struct({
    login: Schema.String,
    type: Schema.optionalKey(Schema.String),
  }),
  head: Schema.Struct({ ref: Schema.String }),
});

type PullRequest = typeof PullRequest.Type;

/** A pull request you follow that merged, for the Inbox message saying so. */
interface Merged {
  readonly repo: string;
  readonly pr: PullRequest;
}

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

/** Whether a pull request was opened by a bot, such as a dependency update. */
const byBot = (pr: PullRequest) =>
  pr.user.type === "Bot" ||
  bots.has(pr.user.login.toLowerCase()) ||
  /\[bot\]$/i.test(pr.user.login);

/**
 * Settle one thread: mark it read when its pull request merged, unless it
 * mentions you, in case that's a question, keeping it in your notifications
 * so you can still see what went in; or dismiss it when it's a merged
 * dependency update, or, while it's unread, when only bots and you have been
 * on it since you last read it. The thread is read again just before, and
 * left when it has changed since, so a new comment is never settled with it.
 * Returns what came of it, and a merged one to tell you of.
 */
const review = Effect.fnUntraced(function* (
  thread: Thread,
  dependencies: boolean,
) {
  const url = thread.subject.url ?? "";
  const prefix = "https://api.github.com/";
  const left = { outcome: "left" as const, merged: null };

  if (!url.startsWith(`${prefix}repos/${thread.repository.full_name}/pulls/`))
    return left;

  const pr = yield* Api.json(
    { endpoint: url.slice(prefix.length), method: "GET" },
    PullRequest,
  );

  const outcome =
    dependencies && settled(pr)
      ? { why: "a merged dependency update", keep: false }
      : pr.merged && thread.reason !== "mention"
        ? { why: "it merged", keep: true }
        : thread.unread && (yield* botsOnly(thread, url))
          ? { why: "only bots and you since you last read it", keep: false }
          : null;

  if (outcome === null) return left;

  const endpoint = `notifications/threads/${thread.id}`;
  const current = yield* Api.json({ endpoint, method: "GET" }, Thread);

  if (current.updated_at !== thread.updated_at) {
    yield* RunLog.info(`${label(thread)}: changed since, so left`);

    return left;
  }

  // Read first, so its last read moves past it and a later run, which sees
  // read and done threads too, leaves it until something new comes
  yield* Api.empty({ endpoint, method: "PATCH" });

  if (!outcome.keep) yield* Api.empty({ endpoint, method: "DELETE" });

  yield* RunLog.info(
    `${label(thread)}: ${outcome.keep ? "marked read" : "dismissed"}, as ${outcome.why}`,
  );

  return {
    outcome: outcome.keep ? ("read" as const) : ("dismissed" as const),
    // A bot's, such as a dependency update, merges too often to tell of
    merged:
      pr.merged && !byBot(pr)
        ? ({ repo: thread.repository.full_name, pr } satisfies Merged)
        : null,
  };
});

/** The Inbox message telling you which pull requests you follow merged. */
export const mergedMessage = (merged: ReadonlyArray<Merged>) =>
  [
    merged.length === 1
      ? "A pull request you follow merged. Its notification is marked read and kept on GitHub:"
      : `${merged.length} pull requests you follow merged. Their notifications are marked read and kept on GitHub:`,
    "",
    ...merged.map(
      ({ repo, pr }) =>
        `- [${repo}#${pr.number}](${pr.html_url}) ${pr.title}, by @${pr.user.login}`,
    ),
  ].join("\n");

/**
 * Tell you in the Plannotator Inbox which pull requests you follow merged,
 * in one thread kept for it, then archive it, as nothing waits on you.
 * Shepherd's own are left to Shepherd, which tells each in the thread it was
 * pushed from. What can't be sent is only logged.
 */
const tell = Effect.fnUntraced(
  function* (merged: ReadonlyArray<Merged>) {
    if (merged.length === 0) return;

    const reporter = yield* Reporter;
    const project = InboxTell.projectOf(yield* Settings.load());

    const shepherd = new Set(
      [
        ...(yield* reporter.shepherd().pipe(
          Effect.map(({ prs }) => prs),
          Effect.orElseSucceed(() => []),
        )),
        ...(yield* reporter
          .shepherdEnded()
          .pipe(Effect.orElseSucceed(() => []))),
      ].flatMap((pr) =>
        pr.number === null ? [] : [`${pr.repo.toLowerCase()}#${pr.number}`],
      ),
    );

    const rest = merged.filter(
      ({ repo, pr }) => !shepherd.has(`${repo.toLowerCase()}#${pr.number}`),
    );

    if (rest.length === 0) return;

    yield* InboxTell.sendAndArchive({
      project_path: project,
      thread: InboxTell.mergedThread,
      subject: InboxTell.mergedThread,
      body: mergedMessage(rest),
      // The same pull requests told again post nothing new
      idempotency_key: `upkeep-merged-${rest
        .map(({ pr }) => pr.html_url)
        .toSorted()
        .join(",")}`,
    });
    yield* RunLog.info(
      `Told you in the Inbox that ${rest.length} pull request${rest.length === 1 ? "" : "s"} merged, and archived it`,
    );
  },
  Effect.catchCause((cause) =>
    RunLog.warn(`Couldn't tell you in the Inbox what merged: ${pretty(cause)}`),
  ),
);

class NotificationsUnchecked extends Schema.TaggedError<NotificationsUnchecked>()(
  "NotificationsUnchecked",
  { count: Schema.Number },
) {
  override get message() {
    return `Couldn't check ${this.count} notification${this.count === 1 ? "" : "s"}`;
  }
}

/** How far back read notifications are looked at, for a merge since. */
const readWindow = 2 * 24 * 60 * 60 * 1000;

/**
 * Whether a thread is unread, or something came on it since it was last
 * read. GitHub lists threads marked done among the read ones, so this is
 * what tells one dealt with from one that moved since.
 */
export const movedSinceRead = (thread: {
  readonly unread: boolean;
  readonly updated_at: string;
  readonly last_read_at: string | null;
}) =>
  thread.unread ||
  thread.last_read_at === null ||
  Date.parse(thread.updated_at) > Date.parse(thread.last_read_at);

/**
 * Review every pull request notification still in your inbox: unread ones,
 * and read ones that moved in the last two days, for a merge since. One that
 * can't be checked is logged and the rest carry on; the run fails at the
 * end, counting them. What merged is told in the Inbox.
 */
export const notifications = Effect.fnUntraced(function* () {
  const tracked = yield* trackedFor(Catalogue.notifications.id);
  const now = yield* Clock.currentTimeMillis;

  const read = (query: Readonly<Record<string, string | number | boolean>>) =>
    Api.pages(
      {
        endpoint: "notifications",
        method: "GET",
        query: { per_page: 100, ...query },
      },
      Schema.Array(Thread),
    ).pipe(Effect.map((pages) => pages.flat()));

  const unread = yield* read({});

  const recent = yield* read({
    all: true,
    since: new Date(now - readWindow).toISOString(),
  });

  // GitHub lists done threads among the read ones, so a read one counts only
  // when something came since it was last read, such as its merge
  const threads = [
    ...new Map(
      [...unread, ...recent].map((thread) => [thread.id, thread]),
    ).values(),
  ].filter(
    (thread) => thread.subject.type === "PullRequest" && movedSinceRead(thread),
  );

  let dismissed = 0;
  let marked = 0;
  let unchecked = 0;
  const merged: Array<Merged> = [];

  for (const thread of threads) {
    const result = yield* review(
      thread,
      tracked(thread.repository.full_name),
    ).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`${label(thread)}: couldn't check: ${pretty(cause)}`).pipe(
          Effect.as({ outcome: "unchecked" as const, merged: null }),
        ),
      ),
    );

    if (result.outcome === "dismissed") dismissed += 1;

    if (result.outcome === "read") marked += 1;

    if (result.outcome === "unchecked") unchecked += 1;

    if (result.merged !== null) merged.push(result.merged);
  }

  yield* tell(merged);

  yield* summary(
    `Dismissed ${dismissed} of ${threads.length} pull request notifications${marked > 0 ? `, ${marked} merged marked read` : ""}${merged.length > 0 ? `, ${merged.length} merged told in the Inbox` : ""}${unchecked > 0 ? `, ${unchecked} couldn't be checked` : ""}`,
  );

  if (unchecked > 0)
    return yield* new NotificationsUnchecked({ count: unchecked });
});
