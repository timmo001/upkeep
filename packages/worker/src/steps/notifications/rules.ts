/**
 * What the `notifications` step does about a thread, a pure module lifted from
 * the old notifications job: which pull requests are merged dependency
 * updates, who a timeline item is from, and the rules themselves (`rule`).
 * A thread with anything on it from a person who isn't him is never
 * dismissed; at most it's marked read once its pull request merged.
 */

const bots = new Set(["renovate[bot]", "dependabot[bot]", "renovate"]);

/** The parts of a pull request the rules read. */
export interface Pull {
  readonly merged: boolean;
  readonly draft: boolean;
  readonly author: string;
  readonly branch: string;
}

/**
 * Whether a pull request is a merged dependency update: opened by Renovate or
 * Dependabot, or from one of their branches, but not Renovate's onboarding.
 */
export const settled = (pr: Pull) =>
  pr.merged &&
  !pr.draft &&
  pr.branch !== "renovate/configure" &&
  (bots.has(pr.author.toLowerCase()) ||
    pr.branch.startsWith("renovate/") ||
    pr.branch.startsWith("dependabot/"));

export interface Actor {
  readonly __typename: string;
  readonly login: string;
}

/** One thing on a pull request's timeline, with who did it. */
export interface Item {
  readonly __typename: string;
  readonly author?: Actor | null | undefined;
  readonly actor?: Actor | null | undefined;
  readonly commit?:
    | {
        readonly author: {
          readonly user: { readonly login: string } | null;
        } | null;
      }
    | undefined;
}

/** Whether an account is a bot, such as Copilot's reviewer or a CI app. */
export const isBot = (actor: Actor | null | undefined) =>
  actor !== null &&
  actor !== undefined &&
  (actor.__typename === "Bot" ||
    /\[bot\]$/i.test(actor.login) ||
    /^copilot/i.test(actor.login));

/** Whether one item is by a bot or by `you`, so it asks nothing of a person. */
export const fromBotOrYou = (item: Item, you: string) => {
  const mine = (login: string | undefined) =>
    login !== undefined && login.toLowerCase() === you.toLowerCase();

  switch (item.__typename) {
    case "IssueComment":
    case "PullRequestReview":
      return (
        item.author !== null &&
        item.author !== undefined &&
        (isBot(item.author) || mine(item.author.login))
      );
    case "HeadRefForcePushedEvent":
    case "BaseRefForcePushedEvent":
    case "ReviewRequestedEvent":
    case "LabeledEvent":
    case "UnlabeledEvent":
      return (
        item.actor !== null &&
        item.actor !== undefined &&
        (isBot(item.actor) || mine(item.actor.login))
      );
    case "PullRequestCommit":
      return mine(item.commit?.author?.user?.login);
    default:
      return false;
  }
};

/**
 * Whether everything in `items` was done by a bot or by `you`, so nothing in
 * it asks anything of a person. Any other kind of item, or one by someone
 * else, counts as a person's. With no items, there's nothing to tell.
 */
export const onlyBotsOrYou = (items: ReadonlyArray<Item>, you: string) =>
  items.length > 0 && items.every((item) => fromBotOrYou(item, you));

/**
 * Notifications that ask something of you, which no bot's activity clears:
 * a mention of you, a review asked of you, or an assignment.
 */
export const personal = new Set(["mention", "review_requested", "assign"]);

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

export type Action = "dismiss" | "mark-read";

export interface Verdict {
  readonly action: Action;
  readonly why: string;
}

export interface Facts {
  /** Why GitHub notified him: `mention`, `review_requested`, `subscribed` and so on. */
  readonly reason: string;
  readonly unread: boolean;
  readonly pull: Pull;
  /** Whether the thread's repository is one Upkeep tracks. */
  readonly tracked: boolean;
  /** What happened on the pull request since he last read the thread. */
  readonly items: ReadonlyArray<Item>;
  readonly you: string;
}

/**
 * What to do with a thread, or nothing to leave it for him: a merged
 * dependency update in a tracked repository is dismissed, any other merged
 * pull request is marked read (kept on GitHub, and left when it mentions
 * him), and an unread thread that only bots and he have been on since he read
 * it is dismissed. Anything a person else said keeps a thread from being
 * dismissed.
 */
export const rule = (facts: Facts): Verdict | undefined => {
  const person = facts.items.some((item) => !fromBotOrYou(item, facts.you));

  if (facts.pull.merged) {
    if (settled(facts.pull) && facts.tracked && !person)
      return { action: "dismiss", why: "a merged dependency update" };

    if (facts.reason !== "mention")
      return { action: "mark-read", why: "it merged" };

    return undefined;
  }

  if (
    facts.unread &&
    !personal.has(facts.reason) &&
    onlyBotsOrYou(facts.items, facts.you)
  )
    return {
      action: "dismiss",
      why: "only bots and you since you last read it",
    };

  return undefined;
};
