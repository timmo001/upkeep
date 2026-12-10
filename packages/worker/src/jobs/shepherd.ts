/**
 * The Shepherd job: every 5 minutes, and at once on an App event about one
 * of its pull requests, read what happened on each. Branches waiting for a
 * pull request look for theirs, merged and closed ones are let go, and each
 * open one is glanced at, then read in full only when it moved: a new head
 * or check state, a notification about it since the last read, an App event,
 * or never read yet. Notifications are read conditionally, so a quiet pass
 * costs none of the rate limit. What it finds goes to the server, which
 * keeps each event once and queues a fix for what's trusted. A pull request
 * in a work repository, outside working time, isn't read and waits as
 * off-hours, so nothing is fixed until working time is back. Notifications
 * about a pull request Shepherd has handled, its workflow runs' too, are
 * then marked done. It also clears the worktrees of pull requests that are
 * done, or idle for a week.
 */
import { Api as GitHubApi, PullRequest } from "@timmo001/effect-gh";
import { type Api, Domain } from "@upkeep/api";
import { Clock, Effect, Option, Schema } from "effect";
import { pretty } from "../Failure";
import * as Kept from "../Kept";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import * as PullRequests from "../shepherd/PullRequests";
import * as Worktrees from "../Worktrees";
import { workTimeOf } from "./attention";
import { failureOf } from "./ci";
import { movedSinceRead } from "./notifications";
import { worktreeId, worktreeKind } from "./shepherd-fix";

const Thread = Schema.Struct({
  id: Schema.String,
  unread: Schema.Boolean,
  updated_at: Schema.String,
  last_read_at: Schema.NullOr(Schema.String),
  subject: Schema.Struct({
    title: Schema.String,
    type: Schema.String,
    url: Schema.NullOr(Schema.String),
  }),
  repository: Schema.Struct({ full_name: Schema.String }),
});

type Thread = typeof Thread.Type;

const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(Thread));

const keyOf = (repo: string, number: number) =>
  `${repo.toLowerCase()}#${number}`;

const branchKeyOf = (repo: string, branch: string) =>
  `${repo.toLowerCase()}:${branch}`;

/**
 * The `owner/name#number` key of the pull request a notification is about.
 * A workflow run's notification names only its branch, so it's the pull
 * request's Shepherd looks after from that branch, if any.
 */
export const pullOf = (
  thread: Thread,
  prs: ReadonlyArray<Domain.ShepherdPr>,
) => {
  if (thread.subject.type === "CheckSuite") {
    const failure = failureOf(thread.subject.title);

    if (failure === undefined) return undefined;

    const key = branchKeyOf(thread.repository.full_name, failure.branch);

    for (const pr of prs)
      if (pr.number !== null && branchKeyOf(pr.repo, pr.branch) === key)
        return keyOf(pr.repo, pr.number);

    return undefined;
  }

  const match = /\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(
    thread.subject.url ?? "",
  );

  return thread.subject.type !== "PullRequest" || match === null
    ? undefined
    : keyOf(match[1] ?? "", Number(match[2]));
};

/** What a pass saw of one pull request, as the server takes it. */
const seenAs = (seen: Api.ShepherdSeen) => seen;

const nameOf = (pr: Domain.ShepherdPr) =>
  pr.number === null ? `${pr.repo}:${pr.branch}` : `${pr.repo}#${pr.number}`;

/** A pull request's notifications: when the latest came, and their threads. */
export interface Notified {
  readonly at: number;
  readonly threads: ReadonlyArray<string>;
}

/**
 * Each pull request's notifications by `owner/name#number`: unread ones, and
 * read ones something came on since, as GitHub lists those marked done among
 * the read. Read conditionally and kept between runs, so an unchanged list
 * costs nothing.
 */
const notified = Effect.fnUntraced(function* (
  kept: Kept.Kept,
  prs: ReadonlyArray<Domain.ShepherdPr>,
) {
  const { value } = yield* kept.get({
    endpoint: "notifications",
    query: { all: "true", per_page: 50 },
  });

  const threads = yield* decodeThreads(value);
  const latest = new Map<string, Notified>();

  for (const thread of threads) {
    const key = movedSinceRead(thread) ? pullOf(thread, prs) : undefined;

    if (key === undefined) continue;

    const before = latest.get(key);

    latest.set(key, {
      at: Math.max(before?.at ?? 0, Date.parse(thread.updated_at)),
      threads: [...(before?.threads ?? []), thread.id],
    });
  }

  return latest;
});

/**
 * When a pull request may be read and fixed: its own hours, else its
 * repository's, else working hours for one on your work sites, such as
 * `github.com/home-assistant`, and any time for the rest.
 */
export const hoursOf = (
  pr: Domain.ShepherdPr,
  repos: ReadonlyArray<Domain.ShepherdRepo>,
  workSites: ReadonlyArray<string>,
): Domain.ShepherdHours =>
  pr.hours ??
  repos.find((repo) => repo.repo.toLowerCase() === pr.repo.toLowerCase())
    ?.hours ??
  (Domain.onSite(`https://github.com/${pr.repo}`, workSites) ? "work" : "any");

/**
 * Whether a pull request waits for working time: its hours are working
 * hours, and the work-time check says it isn't work time. Without a check,
 * nothing waits.
 */
export const offHours = (
  hours: Domain.ShepherdHours,
  workNow: boolean | null,
) => hours === "work" && workNow === false;

/**
 * Whether Shepherd has handled what a pull request's notifications are
 * about: it read the pull request since the latest came, nothing trusted
 * waits for a fix nor is one under way, and it isn't stopped, which leaves
 * them for you.
 */
export const handled = (pr: Domain.ShepherdPr, note: Notified) =>
  pr.waiting === 0 &&
  pr.state !== "fixing" &&
  pr.state !== "stopped" &&
  pr.readAt !== null &&
  note.at <= pr.readAt;

/**
 * Mark done the notifications of each pull request Shepherd has handled, so
 * they leave your inbox rather than stay there read. Ones you replied to
 * yourself go too. Returns how many.
 */
const markHandled = Effect.fnUntraced(function* (
  prs: ReadonlyArray<Domain.ShepherdPr>,
  notes: ReadonlyMap<string, Notified>,
) {
  let marked = 0;

  for (const pr of prs) {
    if (pr.number === null) continue;

    const note = notes.get(keyOf(pr.repo, pr.number));

    if (note === undefined || !handled(pr, note)) continue;

    // Read, then done: read moves its last read past it, so the next pass,
    // which sees done threads too, leaves it until something new comes
    for (const thread of note.threads) {
      const endpoint = `notifications/threads/${thread}`;

      yield* GitHubApi.empty({ endpoint, method: "PATCH" });
      yield* GitHubApi.empty({ endpoint, method: "DELETE" });
    }

    marked += note.threads.length;
    yield* RunLog.info(
      `Cleared ${note.threads.length} notification${note.threads.length === 1 ? "" : "s"} on ${nameOf(pr)}, as Shepherd has handled them`,
    );
  }

  return marked;
});

/** A branch waiting for its pull request: the open one from it, if there is one yet. */
const waiting = Effect.fnUntraced(function* (pr: Domain.ShepherdPr) {
  const [open] = yield* PullRequest.list({
    repository: pr.repo,
    head: pr.branch,
    state: "open",
    limit: 1,
  });

  if (open === undefined)
    return seenAs({
      id: pr.id,
      state: "waiting",
      head: null,
      events: [],
    });

  yield* RunLog.info(`${nameOf(pr)} has pull request #${open.number} now`);

  return seenAs({
    id: pr.id,
    number: open.number,
    title: open.title,
    state: "open",
    head: open.headRefOid,
    events: [],
  });
});

/**
 * One pull request: glanced at, and read in full when it moved. A merged or
 * closed one is reported so the server lets it go.
 */
const look = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr & { readonly number: number },
  lastNotified: number | undefined,
  trust: PullRequests.Trust,
) {
  const now = yield* Clock.currentTimeMillis;
  const glance = yield* PullRequests.glance(pr.repo, pr.number);

  if (glance.state !== "OPEN") {
    yield* RunLog.info(
      `${nameOf(pr)} ${glance.state === "MERGED" ? "merged" : "closed"}, so Shepherd lets it go`,
    );

    return seenAs({
      id: pr.id,
      state: glance.state === "MERGED" ? "merged" : "closed",
      head: glance.head,
      events: [],
    });
  }

  const mark = PullRequests.markOf(glance);

  const why = [
    ...(pr.readAt === null ? ["never read"] : []),
    ...(pr.stale ? ["an App event"] : []),
    ...(pr.readMark !== null && pr.readMark !== mark
      ? ["its head or checks moved"]
      : []),
    ...(lastNotified !== undefined && lastNotified > (pr.readAt ?? 0)
      ? ["a notification"]
      : []),
  ];

  if (why.length === 0)
    return seenAs({
      id: pr.id,
      state: "open",
      title: glance.title,
      head: glance.head,
      branch: glance.branch,
      base: glance.base,
      stack: glance.stack,
      events: PullRequests.conflictOf(glance, now),
    });

  const full = yield* PullRequests.read(pr.repo, pr.number);

  const events = yield* PullRequests.eventsOf(
    pr.repo,
    full,
    pr.addedAt,
    trust,
    now,
  );

  yield* RunLog.info(
    `${nameOf(pr)}: read in full for ${why.join(" and ")}, ${full.checks.toLowerCase()} checks, ${events.length} things to look at`,
  );

  return seenAs({
    id: pr.id,
    state: "open",
    title: full.title,
    head: full.head,
    branch: full.branch,
    base: full.base,
    stack: full.stack,
    readMark: PullRequests.markOf(full),
    events,
  });
});

/** How long a pull request's worktree is kept with no fix using it. */
const idleMillis = 7 * 24 * 60 * 60 * 1000;

/**
 * Remove the worktrees of pull requests Shepherd no longer looks after, and
 * of ones no fix has used for a week; the next fix makes it again. A held
 * fix's commit is kept by a ref, so it isn't lost with its worktree.
 */
const tidy = Effect.fnUntraced(
  function* (kept: ReadonlyArray<Domain.ShepherdPr>) {
    const now = yield* Clock.currentTimeMillis;
    const ids = new Set(kept.map(worktreeId));

    for (const { directory, changed } of yield* Worktrees.agents(
      worktreeKind,
    )) {
      const id = directory.split("-").at(-1) ?? "";

      if (ids.has(id) && now - changed <= idleMillis) continue;

      yield* RunLog.info(`Removing Shepherd's worktree ${directory}`);
      yield* Worktrees.discard(directory);
    }
  },
  Effect.catchCause((cause) =>
    RunLog.warn(`Couldn't tidy Shepherd's worktrees: ${pretty(cause)}`),
  ),
);

export const shepherd = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = yield* Settings.load();
  const { prs, repos, paused } = yield* reporter.shepherd();

  if (paused) return yield* summary("Shepherd is paused, so nothing was read");

  if (prs.length === 0)
    return yield* summary("Shepherd isn't looking after any pull requests");

  const kept = yield* Kept.make("shepherd");

  const lastNotified = yield* notified(kept, prs).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't read your notifications: ${pretty(cause)}`).pipe(
        Effect.as(new Map<string, Notified>()),
      ),
    ),
  );

  const trust = yield* PullRequests.makeTrust(settings.shepherd?.trusted ?? []);

  // The same work sites and work-time check the Attention page uses
  const workNow = yield* workTimeOf(settings.attention);
  const workSites = settings.attention?.work ?? [];

  const seen: Array<Api.ShepherdSeen> = [];
  let failed = 0;
  let away = 0;

  for (const pr of prs) {
    const number = pr.number;

    // Work waits for working time, unread, so nothing is fixed meanwhile
    if (number !== null && offHours(hoursOf(pr, repos, workSites), workNow)) {
      away += 1;
      seen.push({
        id: pr.id,
        state: "open",
        head: null,
        offHours: true,
        events: [],
      });

      continue;
    }

    const one = yield* (
      number === null
        ? waiting(pr)
        : look(
            { ...pr, number },
            lastNotified.get(keyOf(pr.repo, number))?.at,
            trust,
          )
    ).pipe(
      Effect.map(Option.some),
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't read ${nameOf(pr)}: ${pretty(cause)}`).pipe(
          Effect.as(Option.none<Api.ShepherdSeen>()),
        ),
      ),
    );

    if (Option.isSome(one)) seen.push(one.value);
    else failed += 1;
  }

  const reported = yield* reporter.shepherdReport(seen);

  // As the server has them now, after what this pass read
  const read = yield* markHandled(
    (yield* reporter.shepherd()).prs,
    lastNotified,
  ).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(
        `Couldn't clear handled notifications: ${pretty(cause)}`,
      ).pipe(Effect.as(0)),
    ),
  );

  const ended = new Set(
    seen.flatMap((one) =>
      one.state === "merged" || one.state === "closed" ? [one.id] : [],
    ),
  );

  yield* tidy(prs.filter((pr) => !ended.has(pr.id)));

  yield* summary(
    [
      `Read ${seen.length} of Shepherd's ${prs.length} pull requests`,
      `${reported.added} new things to look at`,
      ...(reported.joined > 0 ? [`${reported.joined} joined`] : []),
      ...(reported.ended > 0 ? [`${reported.ended} merged or closed`] : []),
      ...(read > 0 ? [`${read} notifications cleared`] : []),
      ...(away > 0 ? [`${away} left until working time`] : []),
      ...(failed > 0 ? [`${failed} couldn't be read`] : []),
    ].join(", "),
  );
}, Effect.scoped);
