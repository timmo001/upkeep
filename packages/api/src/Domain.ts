/**
 * What the server and workers pass between them: jobs, their runs, each run's
 * log, the releases that start them and the inbox of what changed. Times are
 * milliseconds since the Unix epoch.
 */
import { Effect, Match, Option, Schema } from "effect";
import { ReportId } from "./Reports";

/** A job's ID, such as `releases`, used in commands and URLs. */
export const JobId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
);

export type JobId = typeof JobId.Type;

/**
 * Which of a worker's lanes runs a job. Each lane runs one run at a time, or
 * as many as the worker's settings give it, so a job only waits behind the
 * jobs in its own lane: `heal` for heals, which
 * can run an agent for a long while, `agent` for the agents you ask for,
 * such as a change, which free the lane once the agent is going, `quick` for
 * short jobs that read APIs or ask an agent for a few lines, `repos` for jobs
 * that clone and push to repositories, which take turns, `checks` for jobs
 * that read repositories or run their checks without pushing, so they don't
 * wait behind a long push, `command` for what the dashboard asks for, which a
 * worker checks for often so a click is answered in seconds, `machine` for
 * jobs that update the worker's own machine, `wiki` for filing into the
 * wiki, one run at a time, without waiting behind heals, reviews or surveys,
 * and `survey` for wiki surveys, each a long agent session on one repository.
 */
export const Lane = Schema.Literals([
  "heal",
  "agent",
  "quick",
  "repos",
  "checks",
  "command",
  "machine",
  "wiki",
  "survey",
]);

export type Lane = typeof Lane.Type;

/** A job the server knows, and what starts it besides a run button. */
export const Job = Schema.Struct({
  id: JobId,
  name: Schema.String,
  description: Schema.String,
  /** A cron expression it runs on, or null when it has no schedule. */
  schedule: Schema.NullOr(Schema.String),
  /** Whether a new release of one of the repositories starts it. */
  onRelease: Schema.Boolean,
  lane: Lane,
  /**
   * Whether it works on repositories, and so only on the ones tracked on the
   * server and opted into it.
   */
  tracked: Schema.Boolean,
  /**
   * Another job whose tracked repositories it works on, with no opt-in of its
   * own, such as `drift-review` with `drift`'s. Missing from older servers.
   */
  trackedAs: Schema.optionalKey(JobId),
  /**
   * Whether it runs once on every live worker rather than once overall, to
   * update the machine itself. Missing from older servers.
   */
  machine: Schema.optionalKey(Schema.Boolean),
  /** The `dot up` stage a machine job runs. Missing from older servers. */
  stage: Schema.optionalKey(Schema.String),
  /**
   * Whether a machine job only runs on the workers that list its stage, so a
   * worker that doesn't list its stages never runs it.
   */
  optIn: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether a run of it for every repository is queued as a batch of runs,
   * one for each repository tracked for it, so each is short and fails,
   * heals and runs again on its own. Missing from older servers.
   */
  fanOut: Schema.optionalKey(Schema.Boolean),
});

export interface Job extends Schema.Schema.Type<typeof Job> {}

/** A repository's release, as `owner/name` and its tag. */
export const Release = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)),
  tag: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String,
});

export interface Release extends Schema.Schema.Type<typeof Release> {}

/** A repository as `owner/name`. */
export const RepoName = Schema.String.check(
  Schema.isPattern(/^[\w.-]+\/[\w.-]+$/),
);

/**
 * The GitHub webhook events Upkeep takes. The pull request, review and check
 * events are for Shepherd's pull requests, and only matter on those.
 */
export const GitHubEventName = Schema.Literals([
  "release",
  "push",
  "workflow_run",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "check_run",
  "check_suite",
]);

export type GitHubEventName = typeof GitHubEventName.Type;

/** The most changed paths a push event carries. */
export const maxEventPaths = 300;

/**
 * What Upkeep reads from one GitHub webhook delivery, as the events Worker
 * queues it: a queue message is capped at 128 KB, and a push payload can be
 * far bigger, so only these fields are kept.
 */
export const GitHubEvent = Schema.Struct({
  /** GitHub's delivery ID, from `X-GitHub-Delivery`, which a repeat keeps. */
  delivery: Schema.String.check(Schema.isMinLength(1)),
  event: GitHubEventName,
  /** Such as `released` or `completed`; null for a push. */
  action: Schema.NullOr(Schema.String),
  repo: RepoName,
  defaultBranch: Schema.NullOr(Schema.String),
  /** Who caused it, by login. */
  sender: Schema.NullOr(Schema.String),
  /** For a push: the ref pushed, such as `refs/heads/main`. */
  ref: Schema.NullOr(Schema.String),
  /** For a push: the paths its commits added, changed or removed, at most `maxEventPaths`. */
  paths: Schema.Array(Schema.String),
  /** For a push: whether it changed more paths than `paths` holds. */
  truncated: Schema.Boolean,
  /** For a release: its tag and page. */
  release: Schema.NullOr(
    Schema.Struct({ tag: Schema.String, url: Schema.String }),
  ),
  /** For a workflow run: its workflow's name, branch and conclusion. */
  workflow: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      branch: Schema.NullOr(Schema.String),
      conclusion: Schema.NullOr(Schema.String),
    }),
  ),
  /**
   * For a pull request, review or check: the pull requests it's about, their
   * head branch, and for a closed pull request whether it merged. Missing
   * from events queued before Shepherd.
   */
  pullRequest: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        numbers: Schema.Array(Schema.Int),
        branch: Schema.NullOr(Schema.String),
        title: Schema.NullOr(Schema.String),
        merged: Schema.Boolean,
      }),
    ),
  ),
  /** When the Worker received it. */
  at: Schema.Finite,
});

export interface GitHubEvent extends Schema.Schema.Type<typeof GitHubEvent> {}

/** What the Activity page lists. */
export const TimelineKind = Schema.Literals([
  "commit",
  "push",
  "pull_request",
  "issue",
  "review",
  "comment",
  "release",
]);

export type TimelineKind = typeof TimelineKind.Type;

/** Who did it, as the Activity page filters it. */
export const TimelineWho = Schema.Literals(["you", "bots", "others"]);

export type TimelineWho = typeof TimelineWho.Type;

/** The issue or pull request an Activity item belongs to, which groups it. */
export const TimelineSubject = Schema.Struct({
  /** `owner/repo#123`. */
  key: Schema.String,
  kind: Schema.Literals(["issue", "pull_request"]),
  number: Schema.Int,
  title: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  author: Schema.NullOr(Schema.String),
  url: Schema.String,
  /** Its labels' names; empty from a worker older than labels. */
  labels: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});

export interface TimelineSubject extends Schema.Schema.Type<
  typeof TimelineSubject
> {}

/**
 * One thing that happened on GitHub, for the Activity page. Its `id` is the
 * same whichever source found it, such as `comment:123` or
 * `commit:owner/repo@sha`, so it's kept once.
 */
export const TimelineItem = Schema.Struct({
  id: Schema.String,
  kind: TimelineKind,
  /** Such as opened, closed, merged, approved, commented, pushed or published. */
  action: Schema.String,
  repo: RepoName,
  actor: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  /** The commit's subject, the release's name or a comment's first line. */
  title: Schema.String,
  url: Schema.String,
  subject: Schema.NullOr(TimelineSubject),
});

export interface TimelineItem extends Schema.Schema.Type<typeof TimelineItem> {}

/**
 * An issue or pull request with its latest activity, newest first, or one
 * item that belongs to none, such as a commit or a release.
 */
export const TimelineGroup = Schema.Struct({
  /** The subject's key, or the item's ID when it has none. */
  key: Schema.String,
  subject: Schema.NullOr(TimelineSubject),
  lastAt: Schema.Finite,
  items: Schema.Array(TimelineItem),
  /** How many older items of the group aren't sent. */
  more: Schema.Int,
});

export interface TimelineGroup extends Schema.Schema.Type<
  typeof TimelineGroup
> {}

/** A page of the Activity page's groups, by their latest activity. */
export const Timeline = Schema.Struct({
  groups: Schema.Array(TimelineGroup),
  /** The cursor to ask `before` for the next page, null at the end. */
  next: Schema.NullOr(Schema.String),
});

export interface Timeline extends Schema.Schema.Type<typeof Timeline> {}

/**
 * An installation token for the GitHub App, which a worker runs its jobs'
 * `gh` and `git` calls with, when it expires, and the account the App is
 * installed on, which stands in for `GET /user`, since the token can't read it.
 * `coAuthor` is the App's bot as a commit's `Co-authored-by` names it, such as
 * `upkeep[bot] <123+upkeep[bot]@users.noreply.github.com>`, when the server
 * could look it up.
 */
export const GitHubToken = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.Finite,
  account: Schema.String,
  coAuthor: Schema.optionalKey(Schema.String),
});

export interface GitHubToken extends Schema.Schema.Type<typeof GitHubToken> {}

/**
 * What started a run. A heal is queued by the server for a failed run, and
 * an `event` run by a GitHub event, such as a release being published.
 */
export const Trigger = Schema.Literals([
  "schedule",
  "release",
  "manual",
  "heal",
  "event",
]);

export type Trigger = typeof Trigger.Type;

/**
 * Where a run is: waiting for a worker, on one, or done. A run cancelled
 * while it was running is `cancelled`; one cancelled while queued is dropped.
 * A run that found nothing to do, such as a bump of a release with no
 * consumers, is `skipped`. One that found work only an agent can do, such as
 * a drift review, and handed it to a heal without anything failing, is
 * `handed-off`.
 *
 * A run that fails moves on from there as it's healed: `heal-waiting` while
 * the daily heal limit holds its heal, `healing` while a heal is queued or
 * deciding, then `retrying`, `with-agent`, `fix-pushed`, `needs-you` or
 * `parked` as the heal goes. A later run of the same job and scope passing
 * settles it as `healed` after a heal, or `recovered` without one. `failed`
 * is left for a failure nothing is healing. A run that stopped because a part
 * of GitHub stayed down is `github-down`: it's run again rather than healed,
 * and settles the same way.
 *
 * A heal run ends as what it did: `retried`, `fix-pushed`, `nothing-to-fix`,
 * `needs-you` or `parked`, or `failed` when the heal itself broke.
 */
export const RunState = Schema.Literals([
  "queued",
  "running",
  "succeeded",
  "skipped",
  "handed-off",
  "failed",
  "heal-waiting",
  "healing",
  "retrying",
  "with-agent",
  "fix-pushed",
  "needs-you",
  "parked",
  "github-down",
  "healed",
  "recovered",
  "retried",
  "nothing-to-fix",
  "cancelled",
]);

export type RunState = typeof RunState.Type;

/**
 * The states of a failure nothing has settled yet: red, being healed, waiting
 * on you, or on GitHub.
 */
export const openStates = [
  "failed",
  "heal-waiting",
  "healing",
  "retrying",
  "with-agent",
  "fix-pushed",
  "needs-you",
  "parked",
  "github-down",
] as const satisfies ReadonlyArray<RunState>;

/** The states of a run that failed, whether it's been settled or not. */
export const failedStates = [
  ...openStates,
  "healed",
  "recovered",
] as const satisfies ReadonlyArray<RunState>;

/** What a heal run can end as. */
export const healResults = [
  "retried",
  "fix-pushed",
  "nothing-to-fix",
  "needs-you",
  "parked",
  "failed",
] as const satisfies ReadonlyArray<RunState>;

const open: ReadonlySet<RunState> = new Set(openStates);

/**
 * Whether a run is a failure nothing has settled yet. A heal run's result is
 * about the run it healed, so it never is.
 */
export const isOpen = (run: {
  readonly state: RunState;
  readonly heal: unknown;
}) => run.heal === null && open.has(run.state);

/**
 * The jobs whose runs someone asked for and watched, such as the dashboard's
 * commands: a failure of one was seen as it happened, and nothing later runs
 * the same again, so it keeps its state but is never still open.
 */
export const seenJobs: ReadonlyArray<string> = ["command"];

/** Whether a run is a failure still waiting to be settled, as Still open lists. */
export const isStillOpen = (run: {
  readonly job: string;
  readonly state: RunState;
  readonly heal: unknown;
}) => isOpen(run) && !seenJobs.includes(run.job);

/**
 * The states of a failure a heal has taken on: waiting for one, being healed
 * or retried. The heal asks you itself when it can't settle it, so while it's
 * in one of these, what the run left for you waits.
 */
export const healingStates = [
  "heal-waiting",
  "healing",
  "with-agent",
  "retrying",
] as const satisfies ReadonlyArray<RunState>;

const healing: ReadonlySet<RunState> = new Set(healingStates);

/**
 * Whether a run left something for a person that needs them now: not while a
 * heal works on it, as it can't both need you and be healed.
 */
export const waitsOnYou = (run: {
  readonly state: RunState;
  readonly attention: boolean;
}) => run.attention && !healing.has(run.state);

/** How a run can end. `github-down` is a failure GitHub caused. */
export const Outcome = Schema.Literals([
  "succeeded",
  "skipped",
  "handed-off",
  "failed",
  "github-down",
]);

export type Outcome = typeof Outcome.Type;

/**
 * A repository Upkeep looks after, and the jobs it's opted into. A job that
 * works on repositories leaves every other one alone.
 */
export const TrackedRepo = Schema.Struct({
  repo: RepoName,
  jobs: Schema.Array(JobId),
  addedAt: Schema.Finite,
  /**
   * Its name as people write it, such as `System Bridge`, from its README's
   * first heading. Null until the watch job has read it.
   */
  title: Schema.NullOr(Schema.String),
  /**
   * The name to show it by, over its title, such as `[HA] Card Energy
   * Breakdown`. Null to show the title.
   */
  name: Schema.NullOr(Schema.String),
  /**
   * Who set `name`: `you`, from the dashboard or CLI, or a `worker`, from
   * the command in its `names` setting. A worker never replaces your name.
   */
  namedBy: Schema.NullOr(Schema.Literals(["you", "worker"])),
});

export interface TrackedRepo extends Schema.Schema.Type<typeof TrackedRepo> {}

/**
 * What a heal works on: Upkeep itself, a consumer whose checks failed after
 * a bump, or several consumers the same run failed in, fixed together in one
 * agent session. The agent's reach is set by it.
 */
export const Target = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("upkeep") }),
  Schema.Struct({ kind: Schema.Literal("consumer"), repo: RepoName }),
  Schema.Struct({
    kind: Schema.Literal("consumers"),
    repos: Schema.Array(RepoName).check(Schema.isMinLength(2)),
  }),
]);

export type Target = typeof Target.Type;

/** The repositories a heal works on: none for Upkeep itself. */
export const targetRepos = (target: Target): ReadonlyArray<string> => {
  switch (target.kind) {
    case "upkeep":
      return [];
    case "consumer":
      return [target.repo];
    case "consumers":
      return target.repos;
  }
};

/** A heal's target as people read it, such as `timmo001/a and timmo001/b`. */
export const targetName = (target: Target) => {
  const repos = targetRepos(target);

  return Match.value(repos.length).pipe(
    Match.when(0, () => "Upkeep"),
    Match.when(1, () => repos[0] ?? ""),
    Match.orElse(
      () => `${repos.slice(0, -1).join(", ")} and ${repos.at(-1) ?? ""}`,
    ),
  );
};

/** An OpenCode model and its variant, as an agent runs it. */
export const AgentModel = Schema.Struct({
  model: Schema.String,
  variant: Schema.NullOr(Schema.String),
});

export interface AgentModel extends Schema.Schema.Type<typeof AgentModel> {}

/** An agent a worker can hand a fix to, and what it's for. */
export const Agent = Schema.Struct({
  ...AgentModel.fields,
  /** What the decision model reads to pick it. */
  for: Schema.String,
});

export interface Agent extends Schema.Schema.Type<typeof Agent> {}

/** Which catch-up runs a worker takes, as its `catchUp.schedule` says. */
export const CatchUpRole = Schema.Literals(["first", "fallback", "manual"]);

export type CatchUpRole = typeof CatchUpRole.Type;

/**
 * The agents a worker is set up with: where its heal decisions are made, as
 * `provider/model`, or null without a decision model, and its fix agents.
 * The first agent is the default; the last takes the heals the decision
 * model isn't sure about.
 */
export const AgentSetup = Schema.Struct({
  decisions: Schema.NullOr(Schema.String),
  agents: Schema.Array(Agent),
  /**
   * Whether it can open an agent for you from the Attention page, with
   * `attention.launch` in its settings. Older workers don't say.
   */
  launch: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /**
   * Whether it can open an agent's session for you, with
   * `attention.resume` in its settings. Older workers don't say.
   */
  resume: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /**
   * Whether it can open a pull request's review in Plannotator for you, with
   * `attention.review` in its settings. Older workers don't say.
   */
  review: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /**
   * Which catch-up runs it takes: the scheduled one `first`, the scheduled
   * one once the first has had 15 minutes as the `fallback`, or only those
   * asked of it (`manual`). Null without a model to write one up; older
   * workers don't say.
   */
  catchUp: Schema.NullOr(CatchUpRole).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * Where its Plannotator Inbox is published on the tailnet, such as
   * `https://host.tailnet.ts.net:38079/`, for links to the threads it keeps.
   * Null when it isn't; older workers don't say.
   */
  inbox: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
});

export interface AgentSetup extends Schema.Schema.Type<typeof AgentSetup> {}

/** A thread in an Inbox published at `inbox`, as a link that opens it there. */
export const inboxThreadUrl = (inbox: string, thread: string) =>
  `${inbox.replace(/\/?$/, "/")}#thread=${encodeURIComponent(thread)}`;

/**
 * The thread a link to an Inbox opens, from its `#thread=msg_...` fragment, or
 * null for any other link. The host is ignored: the Inboxes are linked, so a
 * thread resolves through whichever Inbox Upkeep is connected to.
 */
export const inboxThreadIdOf = (url: string): string | null => {
  const hash = url.indexOf("#");

  if (hash === -1) return null;

  const id = new URLSearchParams(url.slice(hash + 1)).get("thread");

  return id !== null && id.startsWith("msg_") ? id : null;
};

/**
 * The `dot up` stages a worker runs, any it runs on a cron of its own,
 * whether it takes no other jobs, keeping only its own machine current, and
 * the other jobs it takes when it takes only some.
 */
export const WorkerMachine = Schema.Struct({
  stages: Schema.Array(Schema.String),
  schedules: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  only: Schema.Boolean,
  /** The jobs other than machine jobs it takes; every one when missing. */
  jobs: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface WorkerMachine extends Schema.Schema.Type<
  typeof WorkerMachine
> {}

/** A worker's agents, as it last told the server when it asked for work. */
export const WorkerAgents = Schema.Struct({
  worker: Schema.String,
  ...AgentSetup.fields,
  /**
   * Its machine stages. Missing from older workers, which run every stage but
   * the opt-in ones.
   */
  machine: Schema.optionalKey(WorkerMachine),
  at: Schema.Finite,
});

export interface WorkerAgents extends Schema.Schema.Type<typeof WorkerAgents> {}

/** What the decision model chose for a failed run. */
export const HealDecision = Schema.Literals(["retry", "fix", "park", "ask"]);

export type HealDecision = typeof HealDecision.Type;

/**
 * A heal's record: the failed run, what the decision model chose and why,
 * the model and variant of the agent, what it did, its commit and its
 * OpenCode session. The worker fills it in as the heal goes.
 */
export const Heal = Schema.Struct({
  /** The failed or lost run. */
  of: Schema.String,
  /** That run's job. */
  job: JobId,
  target: Target,
  decision: Schema.NullOr(HealDecision),
  reason: Schema.NullOr(Schema.String),
  /**
   * The decision model that chose, as `provider/model`, or null when nothing
   * chose and the fallback did.
   */
  decidedBy: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  variant: Schema.NullOr(Schema.String),
  actions: Schema.Array(Schema.String),
  commit: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
  /** Where the agent worked, on the run's worker. */
  directory: Schema.NullOr(Schema.String),
  /**
   * Whether the worker shared the session with the server, so any worker
   * can open it.
   */
  shared: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /** The failure's issue in triage, when the server reports to one. */
  issue: Schema.NullOr(Schema.String),
});

export interface Heal extends Schema.Schema.Type<typeof Heal> {}

/**
 * The same failure, or one like it, from triage: its title, where it stands,
 * and its notes, such as how it was fixed.
 */
export const Precedent = Schema.Struct({
  title: Schema.String,
  state: Schema.String,
  notes: Schema.Array(Schema.String),
});

export interface Precedent extends Schema.Schema.Type<typeof Precedent> {}

/**
 * A job the server stopped queueing until it's unparked, and why. Resolving
 * its triage issue, when it has one, unparks it.
 */
export const Parked = Schema.Struct({
  reason: Schema.String,
  at: Schema.Finite,
  issue: Schema.NullOr(Schema.String),
});

export interface Parked extends Schema.Schema.Type<typeof Parked> {}

/**
 * A heal of a consumer held back by the heal limit, queued once that
 * consumer's heals free up. A later run of the job that reaches the consumer
 * drops it.
 */
export const WaitingHeal = Schema.Struct({
  /** The failed run it heals. */
  run: Schema.String,
  repo: Schema.String,
  at: Schema.Finite,
});

export interface WaitingHeal extends Schema.Schema.Type<typeof WaitingHeal> {}

/**
 * A job someone turned off, and why: nothing queues it by schedule, release
 * or heal until it's resumed, though it can still be run by hand. Pausing
 * `heal` stops every heal.
 */
export const Paused = Schema.Struct({
  at: Schema.Finite,
  /** The admin who paused it. */
  by: Schema.String,
  reason: Schema.String,
});

export interface Paused extends Schema.Schema.Type<typeof Paused> {}

/**
 * The reason a job is paused for when a person gave none, such as from the
 * CLI.
 */
export const userRequest = "User request";

/**
 * What an inbox entry is about: something that needs a person, a
 * first-party release reaching its consumers, a dependency update, a tool
 * moved by drift, a fix Upkeep pushed, or commits pushed outside Upkeep.
 */
export const EntryKind = Schema.Literals([
  "needs",
  "release",
  "update",
  "drift",
  "fix",
  "commit",
]);

export type EntryKind = typeof EntryKind.Type;

/**
 * A commit a run pushed, such as a bump, a drift update or a heal's fix, or
 * one the watch job found. The optional fields place it in the inbox.
 */
export const Change = Schema.Struct({
  repo: RepoName,
  sha: Schema.String,
  /** The commit message's first line. */
  subject: Schema.String,
  url: Schema.String,
  at: Schema.Finite,
  /**
   * Groups it with the same change in other repositories, such as
   * `release:timmo001/groundwork@0.9.33`. Without it, it's an entry of its own.
   */
  group: Schema.optionalKey(Schema.String),
  /** The group's title, such as `groundwork 0.9.33`. */
  title: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(EntryKind),
  /**
   * It only moved versions, lockfiles, pins or tool versions, with no code or
   * config change, so the inbox folds it away.
   */
  routine: Schema.optionalKey(Schema.Boolean),
  /** Pushed by the person Upkeep works for, rather than a bot. */
  you: Schema.optionalKey(Schema.Boolean),
});

export interface Change extends Schema.Schema.Type<typeof Change> {}

/**
 * The stretch of the inbox a summary covers: from `from` to `to`, and
 * whether it's only the unread entries in it or every entry.
 */
export const Period = Schema.Struct({
  from: Schema.Finite,
  to: Schema.Finite,
  unread: Schema.Boolean,
});

export interface Period extends Schema.Schema.Type<typeof Period> {}

const periodDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
});

/** A period's end as the summary names it, such as `5 November`. */
export const periodDay = (millis: number) => periodDate.format(millis);

/**
 * A period in words, such as "the unread entries from 29 October to 5
 * November" or "the last 7 days, 29 October to 5 November".
 */
export const describePeriod = (period: Period) => {
  const from = periodDay(period.from);
  const to = periodDay(period.to);
  const dates = from === to ? `on ${to}` : `from ${from} to ${to}`;

  if (period.unread) return `the unread entries ${dates}`;

  const days = Math.max(1, Math.round((period.to - period.from) / 86_400_000));

  return `the last ${days === 1 ? "day" : `${days} days`}, ${dates}`;
};

/**
 * Why an agent works on a skill: `merge` brings upstream changes into a
 * skill with local edits, `review` checks a skill against a new release of a
 * tool it covers, `release` does both for everything one tool release moves,
 * and `request` is a change you asked for.
 */
export const SkillWork = Schema.Literals([
  "merge",
  "review",
  "release",
  "request",
]);

export type SkillWork = typeof SkillWork.Type;

/**
 * Where a held skill change stands: the agent is `working` on it, it's
 * `waiting` for you, it's `applying` once approved, it `landed` on the
 * default branch, it's `stale` when its patch no longer applies or fails
 * validation, or it was `dropped`.
 */
export const SkillChangeState = Schema.Literals([
  "working",
  "waiting",
  "applying",
  "landed",
  "stale",
  "dropped",
]);

export type SkillChangeState = typeof SkillChangeState.Type;

/**
 * A change an agent made to a skill, held on the server for your approval,
 * so any worker can land it. Its session and checkout stay on the worker
 * that ran it.
 */
export const SkillChange = Schema.Struct({
  id: Schema.String,
  repo: RepoName,
  /** What it's about: a skill's name, or a tool release as `owner/name tag`. */
  title: Schema.String,
  /** The skills it touches. */
  skills: Schema.Array(Schema.String),
  work: SkillWork,
  /** What started it, such as the upstream SHA, the release or your prompt. */
  reason: Schema.String,
  /** The default branch's commit the patch is against. */
  base: Schema.NullOr(Schema.String),
  /** `git format-patch` output, or null until the agent commits. */
  patch: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
  /** What the agent said last. */
  summary: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
  worker: Schema.String,
  directory: Schema.String,
  state: SkillChangeState,
  /** The commit it landed as. */
  commit: Schema.NullOr(Schema.String),
  /** Why it's stale, or what went wrong. */
  note: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface SkillChange extends Schema.Schema.Type<typeof SkillChange> {}

/**
 * Where an entry for the wiki stands: `queued` until a `wiki` run claims it,
 * `filing` while that run's agent works it into the pages, then `filed` in a
 * commit or `failed` with why. Only the agent failing it fails it: when git,
 * GitHub or the server fails the run around it, it's `queued` again.
 */
export const WikiEntryState = Schema.Literals([
  "queued",
  "filing",
  "filed",
  "failed",
]);

export type WikiEntryState = typeof WikiEntryState.Type;

/**
 * Something an agent or you learned about a repository's code or an outside
 * source, such as a spec, a library or a tool's docs, or a decision on one,
 * sent for the `wiki` job to file into the wiki's pages.
 */
export const WikiEntry = Schema.Struct({
  id: Schema.String,
  /** The source or repository it's about, such as `WCAG 2.2`. */
  about: Schema.String,
  text: Schema.String,
  /**
   * A head start for the filing agent: where to look or what to gather
   * around it. Missing from older servers.
   */
  instructions: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Where it was learned. */
  links: Schema.Array(Schema.String),
  /** The repositories it touches. */
  repos: Schema.Array(RepoName),
  /** The run that sent it, or null when an agent session or you did. */
  run: Schema.NullOr(Schema.String),
  /** The OpenCode session that sent it, when one did. */
  session: Schema.NullOr(Schema.String),
  /**
   * Shared by the entries sent together in one call, which one run files
   * together; null for one sent alone. Missing from older servers.
   */
  group: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: WikiEntryState,
  /** The commit it was filed in, or null when it added nothing new. */
  commit: Schema.NullOr(Schema.String),
  /** What the filing agent said, or why it failed. */
  note: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface WikiEntry extends Schema.Schema.Type<typeof WikiEntry> {}

/**
 * A page of the wiki as the `wiki` job last read it from the vault, such as
 * `sources/wcag-2-2`, for the dashboard and search.
 */
export const WikiPage = Schema.Struct({
  /** Its path in the wiki without `.md`, as its wikilinks name it. */
  path: Schema.String,
  /** The source's or repository's name, or the file's. */
  title: Schema.String,
  /** `spec`, `design-system`, `tool`, `docs`, `repo`, or null for the index and log. */
  kind: Schema.NullOr(Schema.String),
  repos: Schema.Array(Schema.String),
  /** The source's own links; empty from a worker older than them. */
  links: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** Its frontmatter's tags; empty from a worker older than them. */
  tags: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** The day it was last brought up to date. */
  checked: Schema.NullOr(Schema.String),
  body: Schema.String,
  at: Schema.Finite,
});

export interface WikiPage extends Schema.Schema.Type<typeof WikiPage> {}

/** A page that matches a search, with the words around the match. */
export const WikiHit = Schema.Struct({
  path: Schema.String,
  title: Schema.String,
  kind: Schema.NullOr(Schema.String),
  snippet: Schema.String,
});

export interface WikiHit extends Schema.Schema.Type<typeof WikiHit> {}

/**
 * One link of a source a repository follows in its `tooling.yml`, as the
 * `sources` job last saw it: `seen` is its latest release or tag, its feed's
 * newest entry or a hash of its page. `pending` until an agent has reviewed
 * the repository against the change, and `full` when that review is the
 * monthly one, against everything the source says rather than what changed.
 */
export const SourceState = Schema.Struct({
  repo: RepoName,
  source: Schema.String,
  link: Schema.String,
  seen: Schema.NullOr(Schema.String),
  /** What it was before the change a review is pending for. */
  previous: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Finite),
  changedAt: Schema.NullOr(Schema.Finite),
  reviewedAt: Schema.NullOr(Schema.Finite),
  pending: Schema.Boolean,
  full: Schema.Boolean,
  /** Why the link couldn't be read last time. */
  error: Schema.NullOr(Schema.String),
});

export interface SourceState extends Schema.Schema.Type<typeof SourceState> {}

/** How a check of one link went. */
export const SourceCheck = Schema.Struct({
  source: Schema.String,
  link: Schema.String,
  seen: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

export interface SourceCheck extends Schema.Schema.Type<typeof SourceCheck> {}

/**
 * What a repository does with what a source review proposes, set by
 * `proposals:` in its `tooling.yml`: `held` (the default) waits for your
 * answer and builds it once you start it in Upkeep, `always-held` holds even
 * the source list's own updates, `write-up` recommends starting each locally,
 * as the write-up for you to build, and `push` builds and pushes each
 * straight away.
 */
export const ProposalMode = Schema.Literals([
  "held",
  "always-held",
  "write-up",
  "push",
]);

export type ProposalMode = typeof ProposalMode.Type;

/**
 * Where a proposal stands: `waiting` for your answer, `building` while an
 * agent makes it, `applying` while its held patch lands, then `landed`;
 * `approved` once you start it locally, for you to build; `later` after Not now,
 * until `until` or its source changes again; `dropped`; or `stale` when it
 * couldn't be built or no longer applies.
 */
export const ProposalState = Schema.Literals([
  "waiting",
  "building",
  "applying",
  "landed",
  "approved",
  "later",
  "dropped",
  "stale",
]);

export type ProposalState = typeof ProposalState.Type;

/**
 * A change a source review says a repository should make, written up as a
 * decision: what changed, why it matters, how it would be done and what it
 * costs, with a patch when it's held as one.
 */
export const Proposal = Schema.Struct({
  id: Schema.String,
  repo: RepoName,
  /** The source it came from, the wiki page its decision goes to. */
  source: Schema.NullOr(Schema.String),
  title: Schema.String,
  why: Schema.String,
  how: Schema.String,
  tradeOffs: Schema.NullOr(Schema.String),
  /** `git format-patch` output when it's held as a patch. */
  patch: Schema.NullOr(Schema.String),
  /** The default branch's commit the patch is against. */
  base: Schema.NullOr(Schema.String),
  mode: ProposalMode,
  state: ProposalState,
  /** For `later`: when it comes back. */
  until: Schema.NullOr(Schema.Finite),
  /** Your note with your answer, or why it's stale. */
  note: Schema.NullOr(Schema.String),
  /** The commit it landed as. */
  commit: Schema.NullOr(Schema.String),
  /** The agent session that last worked on it. */
  session: Schema.NullOr(Schema.String),
  /**
   * Its open question in the Plannotator Inbox, `<message>/<question>`, until
   * what came of your answer is said there.
   */
  asked: Schema.NullOr(Schema.String),
  /** The Inbox thread it was last asked in, archived once nothing waits there. */
  thread: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface Proposal extends Schema.Schema.Type<typeof Proposal> {}

/** A GitHub issue or pull request, as its canonical URL. */
export const AssistUrl = Schema.String.check(
  Schema.isPattern(
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/,
  ),
);

/**
 * An issue or pull request's URL as `AssistUrl` takes it, without a query,
 * a `#` part, a trailing slash or a pull request's tab such as `/files`.
 */
export const assistUrlOf = (url: string) =>
  url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/^(https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+)\/.*$/, "$1");

/**
 * What an assist gathers besides what you ask. On a pull request: before and
 * after `screenshots` of what it changes, and the results of its `tests`. On
 * an issue: the `details` it's missing and its duplicates, an attempt to
 * `reproduce` it, and what `triage` has seen of the same failure on your
 * machines.
 */
export const AssistEvidence = Schema.Literals([
  "screenshots",
  "tests",
  "details",
  "reproduce",
  "triage",
]);

export type AssistEvidence = typeof AssistEvidence.Type;

/** The evidence a pull request takes; the rest is for issues. */
export const pullEvidence: ReadonlyArray<AssistEvidence> = [
  "screenshots",
  "tests",
];

/** The evidence kinds that fit an issue or pull request URL. */
export const evidenceFor = (url: string): ReadonlyArray<AssistEvidence> =>
  url.includes("/pull/")
    ? pullEvidence
    : AssistEvidence.literals.filter((kind) => !pullEvidence.includes(kind));

/** Why the evidence doesn't fit the URL, or undefined when it does. */
export const evidenceMismatch = (
  url: string,
  evidence: ReadonlyArray<AssistEvidence>,
) =>
  evidence.every((kind) => evidenceFor(url).includes(kind))
    ? undefined
    : "screenshots and tests are for pull requests; details, reproduce and triage for issues";

const evidencePhrases: Record<AssistEvidence, string> = {
  screenshots: "show what this pull request changes",
  tests: "run its checks and report the results",
  details: "find what this issue is missing and anything it duplicates",
  reproduce: "try to reproduce it",
  triage: "check what triage has seen of the same failure",
};

/** The ask an assist gets when it's only asked for evidence. */
export const evidenceAsk = (evidence: ReadonlyArray<AssistEvidence>) =>
  AssistEvidence.literals
    .filter((kind) => evidence.includes(kind))
    .map((kind) => evidencePhrases[kind])
    .join(", and ")
    .replace(/^./, (first) => first.toUpperCase());

/**
 * Where a held assist draft is: `waiting` for your answer in the Inbox,
 * `posting` as the bot while it's sent, `posted`, `revised` into a new run
 * with your note, `dropped` by you or by a newer draft for the same URL, or
 * `failed` to post.
 */
export const AssistDraftState = Schema.Literals([
  "waiting",
  "posting",
  "posted",
  "revised",
  "dropped",
  "failed",
]);

export type AssistDraftState = typeof AssistDraftState.Type;

/** A picture or video a draft carries, without its bytes. */
export const AssistMediaInfo = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  size: Schema.Int,
});

export interface AssistMediaInfo extends Schema.Schema.Type<
  typeof AssistMediaInfo
> {}

/**
 * A comment an assist run's agent drafted for an issue or pull request,
 * held on the server until you approve it in the Inbox and the bot posts it.
 */
export const AssistDraft = Schema.Struct({
  id: Schema.String,
  url: AssistUrl,
  ask: Schema.String,
  body: Schema.String,
  media: Schema.Array(AssistMediaInfo),
  /** The model as the signature names it. */
  model: Schema.String,
  /** What the agent checked, in one line, for the signature. */
  checked: Schema.String,
  /** A pull request's head commit the run checked, to tell when new commits come. */
  head: Schema.NullOr(Schema.String),
  run: Schema.String,
  worker: Schema.String,
  /** The Inbox message and question it went to, as `<message>/<question>`, once it's sent. */
  thread: Schema.NullOr(Schema.String),
  state: AssistDraftState,
  /** The posted comment's URL. */
  comment: Schema.NullOr(Schema.String),
  /** Why it was dropped or failed, or your note on a revised one. */
  note: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface AssistDraft extends Schema.Schema.Type<typeof AssistDraft> {}

/**
 * How much Shepherd does on a pull request without asking, loosest first:
 * `hands-off` ships everything, `light` shows the bigger fixes, `standard`
 * asks about changes in behaviour and `strict` asks about anything past the
 * routine. Each repository has one, and a pull request can override it.
 */
export const ShepherdSetting = Schema.Literals([
  "hands-off",
  "light",
  "standard",
  "strict",
]);

export type ShepherdSetting = typeof ShepherdSetting.Type;

/**
 * When a pull request may be read and fixed: `work` only in working time,
 * as the worker's work-time check says, or `any` time. Where nothing is
 * chosen, a repository on one of your work sites is `work`.
 */
export const ShepherdHours = Schema.Literals(["work", "any"]);

export type ShepherdHours = typeof ShepherdHours.Type;

/**
 * Where a pull request Shepherd looks after is: `pending` while its branch
 * waits for a pull request to open, `watching` for what comes in, `fixing`
 * while a fix runs, `off-hours` while it's work outside working time, when
 * it's neither read nor fixed, and `stopped`, by you or after it gave up,
 * until resumed.
 */
export const ShepherdState = Schema.Literals([
  "pending",
  "watching",
  "fixing",
  "off-hours",
  "stopped",
]);

export type ShepherdState = typeof ShepherdState.Type;

/**
 * What happened on a pull request that Shepherd noticed: a failed `check` on
 * its head commit, a `review`, an unresolved review `thread` someone else
 * spoke last in, a `comment` on its conversation, or a `conflict` with its
 * base branch.
 */
export const ShepherdEventKind = Schema.Literals([
  "check",
  "review",
  "thread",
  "comment",
  "conflict",
  /** The pull request it's stacked on was pushed to, so it's brought up to date. */
  "base",
  /** Your note on a held fix you sent back, for the next fix to act on. */
  "feedback",
]);

export type ShepherdEventKind = typeof ShepherdEventKind.Type;

/** Something Shepherd noticed on a pull request, and the fix that took it up. */
export const ShepherdEvent = Schema.Struct({
  id: Schema.String,
  pr: Schema.String,
  /** What makes it the same event when it's seen again, such as `review:<id>`. */
  key: Schema.String,
  kind: ShepherdEventKind,
  title: Schema.String,
  url: Schema.NullOr(Schema.String),
  /** Who wrote it, by login; null for a check or conflict. */
  author: Schema.NullOr(Schema.String),
  /**
   * Whether it's acted on: from you, someone with write access, Copilot or a
   * bot you added, or a check or conflict. Anyone else's is only shown.
   */
  trusted: Schema.Boolean,
  at: Schema.Finite,
  /** The fix run that took it up, or null while it waits for one. */
  run: Schema.NullOr(Schema.String),
});

export interface ShepherdEvent extends Schema.Schema.Type<
  typeof ShepherdEvent
> {}

/**
 * What happens to a fix: `ship` pushes it, `show` pushes it and marks it out
 * for you, `ask` holds it until you approve, and `follow-up` leaves it for a
 * follow-up issue, as it doesn't belong in the pull request.
 */
export const ShepherdOutcome = Schema.Literals([
  "ship",
  "show",
  "ask",
  "follow-up",
]);

export type ShepherdOutcome = typeof ShepherdOutcome.Type;

/** A kind of fix, and its outcome under each setting. */
export interface ShepherdRow {
  readonly row: string;
  readonly outcomes: Readonly<Record<ShepherdSetting, ShepherdOutcome>>;
}

const outcomes = (
  strict: ShepherdOutcome,
  standard: ShepherdOutcome,
  light: ShepherdOutcome,
  handsOff: ShepherdOutcome,
) => ({ strict, standard, light, "hands-off": handsOff });

/**
 * Every kind of fix and what each setting does with it, loosest first, as
 * the agent picks from. Rules can only move a fix to a stricter row.
 */
export const shepherdRows: ReadonlyArray<ShepherdRow> = [
  {
    row: "Check fixed in tests or fixtures only",
    outcomes: outcomes("ship", "ship", "ship", "ship"),
  },
  {
    row: "Base branch merge, lockfile",
    outcomes: outcomes("ship", "ship", "ship", "ship"),
  },
  {
    row: "Small docs, strings, skill text",
    outcomes: outcomes("ship", "ship", "ship", "ship"),
  },
  {
    row: "Conflict only in lockfiles, generated files or untouched lines",
    outcomes: outcomes("show", "show", "ship", "ship"),
  },
  {
    row: "Small fix for a Copilot comment",
    outcomes: outcomes("ask", "show", "ship", "ship"),
  },
  {
    row: "Turning down a Copilot comment",
    outcomes: outcomes("ask", "show", "ship", "ship"),
  },
  {
    row: "Check fix in real code, behaviour unchanged",
    outcomes: outcomes("ask", "show", "ship", "ship"),
  },
  {
    row: "Check fix that changes behaviour",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "Conflict that needed choices in real code",
    outcomes: outcomes("ask", "show", "show", "ship"),
  },
  {
    row: "New state or timing logic, or 60+ lines or 3+ files",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "A maintainer's decision: rename, design, scope",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "Selectors, types, config or translation keys",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "Turning down a person's comment",
    outcomes: outcomes("ask", "ask", "ask", "ship"),
  },
  {
    row: "Something that should be separate",
    outcomes: outcomes("ask", "ask", "ask", "follow-up"),
  },
];

/** How strict an outcome is: nothing is pushed from `ask` up. */
export const outcomeRank: Readonly<Record<ShepherdOutcome, number>> = {
  ship: 0,
  show: 1,
  ask: 2,
  "follow-up": 2,
};

/** Where a fix stands: `running`, or ended as `done` or `failed`. */
export const ShepherdFixState = Schema.Literals(["running", "done", "failed"]);

export type ShepherdFixState = typeof ShepherdFixState.Type;

/**
 * Your answer to a held fix: `approve` pushes it, `revise` sends it back to
 * the next fix with your note, and `drop` lets it go.
 */
export const ShepherdDecision = Schema.Literals(["approve", "revise", "drop"]);

export type ShepherdDecision = typeof ShepherdDecision.Type;

/**
 * What came of a held fix once its answer was acted on; `agreed` is one
 * that changed nothing, such as turning a comment down, that you agreed with.
 */
export const ShepherdSettled = Schema.Literals([
  "pushed",
  "agreed",
  "revised",
  "dropped",
  "failed",
]);

export type ShepherdSettled = typeof ShepherdSettled.Type;

/**
 * What a fix says on GitHub about one thing that came in, once it lands:
 * `resolve` its review thread, as the fix did what was asked, with no reply;
 * `reply` briefly as you, to turn it down, explain a different fix or answer
 * a question. `evidence` is test results an older worker's fix kept, which
 * are never posted: CI shows them.
 */
export const ShepherdTalk = Schema.Struct({
  /** The event it's about, by its ID. */
  event: Schema.String,
  action: Schema.Literals(["resolve", "reply", "evidence"]),
  text: Schema.NullOr(Schema.String),
});

export interface ShepherdTalk extends Schema.Schema.Type<typeof ShepherdTalk> {}

/** One fix on a pull request: the run that made it, what it did and what came of it. */
export const ShepherdFix = Schema.Struct({
  run: Schema.String,
  pr: Schema.String,
  worker: Schema.String,
  state: ShepherdFixState,
  /** The row it landed in, after the rules. */
  row: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(ShepherdOutcome),
  summary: Schema.NullOr(Schema.String),
  /** The commit it started from, so its own changes are `from..commit`. */
  from: Schema.NullOr(Schema.String),
  /** Its last commit, pushed or held. */
  commit: Schema.NullOr(Schema.String),
  pushed: Schema.Boolean,
  /** What the agent checked, in a line. */
  evidence: Schema.NullOr(Schema.String),
  /** The model and variant its agent ran on, as `provider/model#variant`. */
  agent: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
  /** Its message in the Plannotator Inbox, as `<message id>` or, for a question, `<message id>/<key>`. */
  reported: Schema.NullOr(Schema.String),
  /** Your answer to it while it's held, from the Inbox or the dashboard. */
  answer: Schema.NullOr(ShepherdDecision),
  note: Schema.NullOr(Schema.String),
  /** What came of your answer, and why when it failed. */
  settled: Schema.NullOr(ShepherdSettled),
  settledNote: Schema.NullOr(Schema.String),
  /** What it says on GitHub once it lands, and whether that's been said. */
  talk: Schema.Array(ShepherdTalk),
  talked: Schema.Boolean,
});

export interface ShepherdFix extends Schema.Schema.Type<typeof ShepherdFix> {}

/**
 * Where a pull request sits in its GitHub stack, as GitHub has it: the
 * stack's number, how many pull requests it holds, merged ones too, and this
 * one's position, 1 at the bottom.
 */
export const ShepherdStackPlace = Schema.Struct({
  number: Schema.Int,
  size: Schema.Int,
  position: Schema.Int,
});

export interface ShepherdStackPlace extends Schema.Schema.Type<
  typeof ShepherdStackPlace
> {}

/** A pull request Shepherd looks after, or a pushed branch waiting for one. */
export const ShepherdPr = Schema.Struct({
  id: Schema.String,
  repo: RepoName,
  /** Null while the branch has no pull request. */
  number: Schema.NullOr(Schema.Int),
  branch: Schema.String,
  title: Schema.NullOr(Schema.String),
  /** The setting it works by: its own, or its repository's. */
  setting: ShepherdSetting,
  /** Its own setting over the repository's, or null to take the repository's. */
  override: Schema.NullOr(ShepherdSetting),
  /** Its own hours over the repository's, or null to take the repository's. */
  hours: Schema.NullOr(ShepherdHours),
  state: ShepherdState,
  /** Why it stopped, while it's stopped. */
  stopped: Schema.NullOr(Schema.String),
  /** The session holding it stopped while it works on the stack, and since when. */
  heldBy: Schema.NullOr(Schema.String),
  heldAt: Schema.NullOr(Schema.Finite),
  /** Someone else's pull request you pushed to. */
  theirs: Schema.Boolean,
  /** Someone else's pull request still waiting for you to pick a setting or remove it. */
  confirm: Schema.Boolean,
  /** The OpenCode session it was pushed from, its fixes start from a copy of. */
  session: Schema.NullOr(Schema.String),
  /** Whether the server holds an export of that session. */
  exported: Schema.Boolean,
  /** The Plannotator Inbox thread it was pushed from. */
  thread: Schema.NullOr(Schema.String),
  /** The machine it was pushed from. */
  machine: Schema.NullOr(Schema.String),
  /** Shepherd's own Inbox thread for it, when it had no thread to report in. */
  reportThread: Schema.NullOr(Schema.String),
  /** Its head commit when it was last read. */
  head: Schema.NullOr(Schema.String),
  /** The branch it merges into, when it was last read. */
  base: Schema.NullOr(Schema.String),
  /** Its place in its GitHub stack when it was last read, or null outside one. */
  stack: Schema.NullOr(ShepherdStackPlace),
  /** The copy of its session fixes work in, and the worker that has it. */
  fork: Schema.NullOr(Schema.String),
  forkWorker: Schema.NullOr(Schema.String),
  /** Fixes that failed in a row; the third stops it. */
  attempts: Schema.Int,
  /**
   * What it last read in full: the head commit and the checks' state, as
   * `<sha>:<state>`, so a pass reads it again only once either moves.
   */
  readMark: Schema.NullOr(Schema.String),
  readAt: Schema.NullOr(Schema.Finite),
  /** An App event said something happened, so the next pass reads it in full. */
  stale: Schema.Boolean,
  /** The newest thing noticed on it. */
  lastEvent: Schema.NullOr(ShepherdEvent),
  /** How many trusted events wait for a fix. */
  waiting: Schema.Int,
  addedAt: Schema.Finite,
  updatedAt: Schema.Finite,
});

export interface ShepherdPr extends Schema.Schema.Type<typeof ShepherdPr> {}

/** A repository's Shepherd setting, and whether you chose it or it's where it starts. */
export const ShepherdRepo = Schema.Struct({
  repo: RepoName,
  setting: ShepherdSetting,
  chosen: Schema.Boolean,
  /** The hours you chose for it, or null for where its work sites put it. */
  hours: Schema.NullOr(ShepherdHours),
});

export interface ShepherdRepo extends Schema.Schema.Type<typeof ShepherdRepo> {}

/**
 * Shepherd's pull requests, and the settings of the repositories you chose
 * one for or that have a pull request in it.
 */
export const Shepherd = Schema.Struct({
  /** All of Shepherd is paused: nothing is read or fixed until it carries on. */
  paused: Schema.Boolean,
  prs: Schema.Array(ShepherdPr),
  repos: Schema.Array(ShepherdRepo),
  /** Fixes held for your answer, oldest first. */
  held: Schema.Array(ShepherdFix),
});

export interface Shepherd extends Schema.Schema.Type<typeof Shepherd> {}

/**
 * Where a skill comes from: written here (`authored`), imported unchanged
 * (`imported`) or with local edits (`adapted`), or installed from its origin
 * at a pinned SHA instead of committed (`external`).
 */
export const SkillSource = Schema.Literals([
  "authored",
  "imported",
  "adapted",
  "external",
]);

export type SkillSource = typeof SkillSource.Type;

/** A skill as the Skills page shows it. */
export const SkillInfo = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  source: SkillSource,
  /** The upstream it's imported from, as a GitHub tree URL. */
  origin: Schema.NullOr(Schema.String),
  /** How the import stands against its upstream, from `skill-maintenance`. */
  upstream: Schema.NullOr(
    Schema.Struct({
      state: Schema.String,
      storedSha: Schema.NullOr(Schema.String),
      upstreamSha: Schema.NullOr(Schema.String),
      release: Schema.NullOr(Schema.String),
    }),
  ),
  localEdits: Schema.Array(Schema.String),
  /** The tools it covers, with the tag it was last reviewed against. */
  tools: Schema.Array(
    Schema.Struct({
      repo: Schema.String,
      reviewed: Schema.String,
      latest: Schema.NullOr(Schema.String),
      state: Schema.String,
    }),
  ),
  /** The repositories that keep a copy of it. */
  copies: Schema.Array(Schema.String),
  /** The last commits touching it, newest first. */
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      subject: Schema.String,
      at: Schema.Finite,
    }),
  ),
});

export interface SkillInfo extends Schema.Schema.Type<typeof SkillInfo> {}

/** The skills of one repository, as a worker last read them. */
export const SkillsSnapshot = Schema.Struct({
  repo: RepoName,
  skills: Schema.Array(SkillInfo),
  checkedAt: Schema.Finite,
});

export interface SkillsSnapshot extends Schema.Schema.Type<
  typeof SkillsSnapshot
> {}

/**
 * The Skills page: each repository's skills, their held changes, and when
 * each worker last asked for work, so the page can tell whether the one a
 * change ran on is up, and whether it can open an agent.
 */
export const SkillsPage = Schema.Struct({
  repos: Schema.Array(SkillsSnapshot),
  changes: Schema.Array(SkillChange),
  workers: Schema.Array(
    Schema.Struct({
      worker: Schema.String,
      at: Schema.Finite,
      launch: Schema.Boolean,
    }),
  ),
});

export interface SkillsPage extends Schema.Schema.Type<typeof SkillsPage> {}

/**
 * How much a change matters to whoever uses a release, from nothing to a
 * major version. A dependency's version moving is a different thing.
 */
export const Impact = Schema.Literals(["none", "patch", "minor", "major"]);

export type Impact = typeof Impact.Type;

/** What a dependency is for in what ships. */
export const DependencyRole = Schema.Literals([
  "runtime",
  "peer",
  "development",
  "build",
  "unknown",
]);

export type DependencyRole = typeof DependencyRole.Type;

/**
 * One net change since a repository's last stable release, read from Git: a
 * file, a dependency, package metadata, a submodule pin or a checksum. Its
 * `id` hashes what changed, not when it was read, so a review of it holds
 * until the change itself does.
 */
export const ReleaseFact = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals([
    "file",
    "dependency",
    "metadata",
    "submodule",
    "commit",
    "checksum",
  ]),
  path: Schema.String,
  /** The old path of a renamed file. */
  previousPath: Schema.NullOr(Schema.String),
  changeType: Schema.Literals(["added", "modified", "deleted", "renamed"]),
  /** The old object or dependency value. */
  before: Schema.NullOr(Schema.String),
  /** The new object or dependency value. */
  after: Schema.NullOr(Schema.String),
  dependency: Schema.NullOr(Schema.String),
  role: Schema.NullOr(DependencyRole),
  /** The submodule it's in, for a change in one. */
  submodule: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
  /** The subjects of the commits whose content is still in it. */
  subjects: Schema.optionalKey(Schema.Array(Schema.String)),
  detail: Schema.String,
  /** Lines added and removed, or null for a binary file. */
  changedLines: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  /** Whether everything needed to classify it was read. */
  complete: Schema.Boolean,
  /** Where to see it, for a change in a submodule's upstream. */
  evidenceUrl: Schema.optionalKey(Schema.String),
});

// A type alias rather than an interface merged with the schema, which lint
// would take for a class instance wherever the value is spread
export type ReleaseFact = typeof ReleaseFact.Type;

/** A change with the impact its policy gives it and the one you chose. */
export const ReleaseFinding = Schema.Struct({
  ...ReleaseFact.fields,
  /** The policy's impact, from the first rule that matched. */
  automaticImpact: Impact,
  /** The impact after your review. */
  impact: Impact,
  /** Why the policy gave it that impact. */
  reason: Schema.String,
  /** Whether you chose its impact. */
  reviewed: Schema.Boolean,
});

export type ReleaseFinding = typeof ReleaseFinding.Type;

/** A commit since the last stable release, or in a submodule's upstream. */
export const ReleaseCommit = Schema.Struct({
  id: Schema.String,
  subject: Schema.String,
  /** When it was committed, in ISO format. */
  date: Schema.String,
  submodule: Schema.NullOr(Schema.String),
  url: Schema.optionalKey(Schema.String),
});

export type ReleaseCommit = typeof ReleaseCommit.Type;

/**
 * A comparison of a repository's watched branch with its last stable
 * release: every commit and net change, classified. `complete` is false when
 * evidence is missing, which is never a claim that no release is needed.
 */
export const ReleaseSnapshot = Schema.Struct({
  /** What an action on it is bound to, so a stale page can't act. */
  id: Schema.String,
  repo: RepoName,
  name: Schema.String,
  branch: Schema.String,
  /** The last stable release's tag, or null before the first. */
  releaseTag: Schema.NullOr(Schema.String),
  releaseCommit: Schema.NullOr(Schema.String),
  /** The branch's commit it compared. */
  head: Schema.String,
  /** For a fork: the newest upstream version the branch includes. */
  upstreamBase: Schema.optionalKey(Schema.String),
  checkedAt: Schema.Finite,
  /** The policy and settings it was classified with. */
  policyId: Schema.String,
  /** The release-relevant evidence, which an overall choice is bound to. */
  comparisonId: Schema.String,
  /** The comparison on GitHub. */
  url: Schema.String,
  commits: Schema.Array(ReleaseCommit),
  findings: Schema.Array(ReleaseFinding),
  /** Every net file change, including ones with nothing to classify. */
  files: Schema.Array(ReleaseFact),
  automaticSuggestion: Impact,
  /** The highest impact after your review, or your overall choice. */
  suggestion: Impact,
  /** Whether you chose the overall impact. */
  reviewed: Schema.Boolean,
  complete: Schema.Boolean,
  /** What evidence is missing. */
  errors: Schema.Array(Schema.String),
});

export type ReleaseSnapshot = typeof ReleaseSnapshot.Type;

/** Your impact choices for a repository, bound to the evidence they're for. */
export const ReleaseDecisions = Schema.Struct({
  /** Finding IDs to the impact you chose. */
  findings: Schema.Record(Schema.String, Impact),
  /** An overall impact, for the comparison it was chosen on. */
  overall: Schema.NullOr(
    Schema.Struct({ comparisonId: Schema.String, impact: Impact }),
  ),
});

export type ReleaseDecisions = typeof ReleaseDecisions.Type;

/** How a repository numbers its releases. */
export const Versioning = Schema.Literals([
  "semver",
  "calver",
  "fork",
  "fork-base-js",
]);

export type Versioning = typeof Versioning.Type;

/**
 * What the unreleased job read of one repository, with the settings the page
 * needs: its name and branch, how it numbers releases and when to tell you.
 * `snapshot` is as classified, before your review; null when the comparison
 * failed, which `error` says.
 */
export const ReleaseScan = Schema.Struct({
  repo: RepoName,
  name: Schema.String,
  branch: Schema.String,
  policyId: Schema.String,
  versioning: Versioning,
  fork: Schema.NullOr(
    Schema.Struct({ upstream: Schema.String, suffix: Schema.String }),
  ),
  notify: Schema.Struct({ enabled: Schema.Boolean, minimumImpact: Impact }),
  snapshot: Schema.NullOr(ReleaseSnapshot),
  error: Schema.NullOr(Schema.String),
  attemptedAt: Schema.Finite,
});

export type ReleaseScan = typeof ReleaseScan.Type;

/**
 * A repository on the Releases page: its last comparison with your review
 * applied, kept through a failed one, which marks it stale. `nextVersion` is
 * the tag a release would take, or null with `versionError` saying why.
 */
export const ReleaseEntry = Schema.Struct({
  repo: RepoName,
  name: Schema.String,
  branch: Schema.String,
  snapshot: Schema.NullOr(ReleaseSnapshot),
  stale: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  attemptedAt: Schema.Finite,
  /**
   * The comparison has changes worth a release since a release: a repository
   * that has never released isn't flagged, as it may not want to.
   */
  needsRelease: Schema.Boolean,
  nextVersion: Schema.NullOr(Schema.String),
  versionError: Schema.NullOr(Schema.String),
  versioning: Versioning,
  notify: ReleaseScan.fields.notify,
});

export type ReleaseEntry = typeof ReleaseEntry.Type;

/** The Releases page: each repository tracked for it, and the workers. */
export const ReleasesPage = Schema.Struct({
  repos: Schema.Array(ReleaseEntry),
  workers: SkillsPage.fields.workers,
});

export type ReleasesPage = typeof ReleasesPage.Type;

/**
 * When a schedule added to an agent's session wakes, as OpenCode takes it:
 * after a while, at a time, every so often, or on a cron.
 */
export const ScheduleWhen = Schema.Union([
  Schema.Struct({ in: Schema.String }),
  Schema.Struct({ at: Schema.String }),
  Schema.Struct({ every: Schema.String }),
  Schema.Struct({ cron: Schema.String }),
]);

export type ScheduleWhen = typeof ScheduleWhen.Type;

/**
 * Something the server asks a worker to do once, on demand, as a run of the
 * `command` job: `mark-read` marks a GitHub notification thread read,
 * `start-agent` opens an agent on one worker, which only that one claims,
 * `open-session` opens an agent's OpenCode session on the worker named, and
 * `ask-inbox` has that session ask you in the Plannotator Inbox there,
 * `release-agent` opens an agent to prepare a release on the worker named,
 * `change-agent` opens one there to make a change across repositories,
 * the `schedule-*` commands change the schedules on an agent's session, and
 * `shepherd-merge` merges one of Shepherd's pull requests.
 * The `skill-*` commands run as the `skill-change` job instead, `change` as
 * the `change` job and `catch-up` as the `catch-up` job, and `machine` names
 * the worker a machine job's run is for.
 */
export const Command = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mark-read"),
    thread: Schema.String.check(Schema.isPattern(/^\d+$/)),
  }),
  /**
   * Read everything an Attention item's page shows, as of the fingerprint
   * given, on any worker, and send it back for the page.
   */
  Schema.Struct({
    kind: Schema.Literal("attention-detail"),
    url: Schema.String,
    fingerprint: Schema.String,
  }),
  /**
   * Review a pull request from its Attention page, as you: approve it, ask
   * for changes, which needs a body, or leave a review comment. An approval
   * with `merge` then merges it the way given, only if GitHub lets it now;
   * it never turns on auto-merge.
   */
  Schema.Struct({
    kind: Schema.Literal("review"),
    url: Schema.String,
    event: Schema.Literals(["approve", "request-changes", "comment"]),
    body: Schema.NullOr(Schema.String.check(Schema.isMaxLength(65_000))),
    merge: Schema.optionalKey(Schema.Literals(["squash", "merge", "rebase"])),
  }),
  /**
   * Open a pull request's review in Plannotator, on the worker named,
   * through its `attention.review` command.
   */
  Schema.Struct({
    kind: Schema.Literal("plannotator-review"),
    worker: Schema.String,
    url: Schema.String,
  }),
  /** Comment on a pull request or issue from its Attention page, as you. */
  Schema.Struct({
    kind: Schema.Literal("comment"),
    url: Schema.String,
    body: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(65_000),
    ),
  }),
  /**
   * Merge a pull request from its Attention page, as you, the way given:
   * now when it's ready, or by turning on auto-merge when it isn't yet.
   */
  Schema.Struct({
    kind: Schema.Literal("merge"),
    url: Schema.String,
    method: Schema.Literals(["squash", "merge", "rebase"]),
  }),
  /**
   * Open an agent on an Attention item, on the worker named, with a brief
   * of where it stands and your prompt. `repo` is the repository it starts
   * in; without it, the item's.
   */
  Schema.Struct({
    kind: Schema.Literal("start-agent"),
    worker: Schema.String,
    url: Schema.String,
    repo: Schema.optionalKey(RepoName),
    prompt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4000))),
  }),
  /**
   * Bring a worker's session to the front on `worker`: a pane worker (with
   * `pane`, its hc terminal such as `t7`, and `machine` when it's on another
   * machine) is shown with `herdr-app do agent.focus --terminal <t7>`, as
   * `<machine>/t7` when remote; a headless session is focused where a
   * terminal already runs it, or opened in a new Herdr space running
   * `opencode --session <id>`, on its machine through hc.
   */
  Schema.Struct({
    kind: Schema.Literal("open-session"),
    worker: Schema.String,
    session: Schema.optionalKey(Schema.String),
    pane: Schema.optionalKey(Schema.String),
    machine: Schema.optionalKey(Schema.NullOr(Schema.String)),
    directory: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
  }),
  /**
   * Resume an agent's session that left work for you in the background, on
   * the worker named, telling it to ask you what it needs in the Plannotator
   * Inbox. The session is found as for `open-session`. `run` is the run
   * that needs you, which the agent dismisses once nothing waits on you.
   */
  Schema.Struct({
    kind: Schema.Literal("ask-inbox"),
    worker: Schema.String,
    session: Schema.String,
    directory: Schema.String,
    title: Schema.String,
    run: Schema.optionalKey(Schema.String),
  }),
  /**
   * Make an approved proposal: an agent builds it in its own checkout, then
   * it's checked and pushed, on any worker.
   */
  Schema.Struct({
    kind: Schema.Literal("proposal-build"),
    proposal: Schema.String,
  }),
  /** Land an approved proposal's held patch: apply, check and push it. */
  Schema.Struct({
    kind: Schema.Literal("proposal-apply"),
    proposal: Schema.String,
  }),
  /** Have an agent rewrite a proposal with your comment. */
  Schema.Struct({
    kind: Schema.Literal("proposal-revise"),
    proposal: Schema.String,
    comment: Schema.String.check(Schema.isMaxLength(4000)),
  }),
  /**
   * Have an agent work on a skill in its own checkout and hold what it
   * commits for your approval, on any worker.
   */
  Schema.Struct({
    kind: Schema.Literal("skill-start"),
    repo: RepoName,
    title: Schema.String,
    skills: Schema.Array(Schema.String),
    work: SkillWork,
    reason: Schema.String.check(Schema.isMaxLength(4000)),
  }),
  /** Land a held change: apply its patch, validate and push, on any worker. */
  Schema.Struct({
    kind: Schema.Literal("skill-approve"),
    change: Schema.String,
  }),
  /**
   * Ask for more on a held change. With `worker`, its session resumes there;
   * with null, any worker starts again from its patch.
   */
  Schema.Struct({
    kind: Schema.Literal("skill-revise"),
    change: Schema.String,
    comment: Schema.String.check(Schema.isMaxLength(4000)),
    worker: Schema.NullOr(Schema.String),
  }),
  /**
   * Open an agent on a held change in its checkout, on the worker it ran
   * on, through that worker's `attention.launch`.
   */
  Schema.Struct({
    kind: Schema.Literal("skill-open"),
    change: Schema.String,
    worker: Schema.String,
  }),
  /** Run a machine job on the worker named, which only that one claims. */
  Schema.Struct({
    kind: Schema.Literal("machine"),
    worker: Schema.String,
  }),
  /**
   * Have one agent make the change asked for across the repositories given,
   * in one session over checkouts side by side, checking and pushing each on
   * its own, on any worker. With a `script`, the worker runs it in each
   * checkout first and pushes what it changed once the checks pass, with no
   * agent; the agent takes over only where it fails.
   */
  Schema.Struct({
    kind: Schema.Literal("change"),
    repos: Schema.Array(RepoName).check(Schema.isMinLength(1)),
    prompt: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4000),
    ),
    /** A shell command making the change in each checkout. Missing from older servers. */
    script: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
    ),
  }),
  /**
   * Survey one repository into the wiki now, on the worker that keeps it,
   * with `instructions` as a head start: where to begin and what to look
   * for. The survey still reads the whole repository around it.
   */
  Schema.Struct({
    kind: Schema.Literal("wiki-survey"),
    repo: RepoName,
    instructions: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
    ),
  }),
  /**
   * Open an agent on the worker named, through its `attention.launch`, to
   * make the change asked for across the repositories given, steered by you:
   * it starts in the first one's checkout, briefed with where the others are.
   */
  Schema.Struct({
    kind: Schema.Literal("change-agent"),
    worker: Schema.String,
    repos: Schema.Array(RepoName).check(Schema.isMinLength(1)),
    prompt: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4000),
    ),
  }),
  /**
   * Have an agent in a VM of its own draft a comment for an issue or pull
   * request, held for your approval in the Inbox before the bot posts it, on
   * a worker with `assist` settings. `agent` picks one of its agents by label.
   * `evidence` asks for more, by kind: see {@link AssistEvidence}, whose
   * kinds fit either issues or pull requests.
   */
  Schema.Struct({
    kind: Schema.Literal("assist"),
    url: AssistUrl,
    ask: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
    evidence: Schema.optionalKey(Schema.Array(AssistEvidence)),
    /** Wait for your approval even where the bot would post straight away. */
    hold: Schema.optionalKey(Schema.Boolean),
    agent: Schema.optionalKey(Schema.String),
    /** The held draft this redoes, with your note on it. */
    revise: Schema.optionalKey(
      Schema.Struct({ draft: Schema.String, note: Schema.String }),
    ),
  }).check(
    Schema.makeFilter((assist) =>
      evidenceMismatch(assist.url, assist.evidence ?? []),
    ),
  ),
  /**
   * Open an agent to prepare a repository's release, with its comparison as
   * the brief, on the worker named, through its `attention.launch`.
   */
  Schema.Struct({
    kind: Schema.Literal("release-agent"),
    worker: Schema.String,
    repo: RepoName,
    snapshot: Schema.String,
  }),
  /**
   * Pause, resume or delete a schedule on an agent's session, on the worker
   * the session is on.
   */
  Schema.Struct({
    kind: Schema.Literals([
      "schedule-pause",
      "schedule-resume",
      "schedule-delete",
    ]),
    worker: Schema.String,
    session: Schema.String,
    schedule: Schema.String.check(Schema.isPattern(/^sch_/)),
  }),
  /**
   * Schedule a prompt in an agent's session, on the worker the session is
   * on: `when` as OpenCode takes it, such as `{ every: "5 minutes" }`, and,
   * with `condition`, only once that shell command passes.
   */
  Schema.Struct({
    kind: Schema.Literal("schedule-add"),
    worker: Schema.String,
    session: Schema.String,
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    when: ScheduleWhen,
    condition: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
    ),
    prompt: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4000),
    ),
  }),
  /**
   * Run the catch-up job now, on the worker named, or on any worker that
   * takes it with null. It runs as the `catch-up` job.
   */
  Schema.Struct({
    kind: Schema.Literal("catch-up"),
    worker: Schema.NullOr(Schema.String),
  }),
  /**
   * Open an agent on a Catch up section, or one group in it with `key`
   * (in `now`, an item's `catchUpNowKey`), on the worker named, through its
   * `attention.launch`, with what happened as the brief.
   */
  Schema.Struct({
    kind: Schema.Literal("catch-up-agent"),
    worker: Schema.String,
    section: Schema.String,
    key: Schema.NullOr(Schema.String),
    prompt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4000))),
  }),
  /**
   * Merge one of Shepherd's pull requests with a squash: now when GitHub says
   * it's ready, else by turning on auto-merge, so it merges once it is.
   */
  Schema.Struct({
    kind: Schema.Literal("shepherd-merge"),
    repo: RepoName,
    number: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  /** Run one configured report on a worker, saving its entry and posting to the Inbox. */
  Schema.Struct({
    kind: Schema.Literal("report"),
    reportId: ReportId,
  }),
]);

export type Command = typeof Command.Type;

/** The OpenCode session a run's agent worked in, and its folder on the run's worker. */
export const RunSession = Schema.Struct({
  session: Schema.String,
  directory: Schema.String,
});

export interface RunSession extends Schema.Schema.Type<typeof RunSession> {}

export const Run = Schema.Struct({
  id: Schema.String,
  job: JobId,
  trigger: Trigger,
  /** The release it's for, when a release started it or was given. */
  release: Schema.NullOr(Release),
  /**
   * The one repository it works on, when it was narrowed to one, such as by
   * an event from that repository. Null for every repository the job tracks.
   * Missing from older servers.
   */
  repo: Schema.optionalKey(Schema.NullOr(RepoName)),
  /**
   * For one of a batch, queued for each repository of a job that fans out:
   * the batch, shared by its runs. Missing from older servers.
   */
  batch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** For a command run: what it's asked to do. */
  command: Schema.NullOr(Command),
  state: RunState,
  /** The worker that took it. */
  worker: Schema.NullOr(Schema.String),
  queuedAt: Schema.Finite,
  startedAt: Schema.NullOr(Schema.Finite),
  finishedAt: Schema.NullOr(Schema.Finite),
  /** Why it failed. */
  error: Schema.NullOr(Schema.String),
  /** What a heal run is healing and what it did, or null for other jobs. */
  heal: Schema.NullOr(Heal),
  /**
   * For a run that failed: its heals, oldest first, including one it joined
   * because a heal for the same job and target was already under way.
   * Missing from older servers.
   */
  heals: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The run a heal queued again: on the failed run, and on the heal that
   * queued it. Missing from older servers.
   */
  retry: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** For a retry: the failed run it retries. Missing from older servers. */
  retryOf: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * For a failure that's `healed` or `recovered`: the later run that passed.
   * For a heal run: the run that settled the failure it healed. Missing from
   * older servers.
   */
  settledBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What the run did, in a line or a short paragraph. */
  summary: Schema.NullOr(Schema.String),
  /** The commits it pushed, oldest first. */
  changes: Schema.Array(Change),
  /** It left something for a person, such as a fix an agent couldn't finish. */
  attention: Schema.Boolean,
  /** For a summary run: the stretch of the inbox it covers. */
  period: Schema.NullOr(Period),
  /** For a summary run: the model and variant that wrote it. */
  agent: Schema.NullOr(AgentModel),
  /**
   * The agent's session, for a run with one, such as a change or a heal.
   * Missing from older servers.
   */
  session: Schema.optionalKey(Schema.NullOr(RunSession)),
});

export interface Run extends Schema.Schema.Type<typeof Run> {}

/** A change with the run that made it. */
export const RunChange = Schema.Struct({
  ...Change.fields,
  run: Schema.String,
  job: JobId,
});

export interface RunChange extends Schema.Schema.Type<typeof RunChange> {}

/**
 * What happened over a while, for the overview: how the runs ended, the
 * commits they pushed, newest first, and the runs that left something for a
 * person.
 */
export const Activity = Schema.Struct({
  since: Schema.Finite,
  runs: Schema.Struct({
    succeeded: Schema.Int,
    skipped: Schema.Int,
    /** Missing from older servers. */
    handedOff: Schema.optionalKey(Schema.Int),
    /** Runs that failed, whether or not they've been healed since. */
    failed: Schema.Int,
    cancelled: Schema.Int,
    heals: Schema.Int,
  }),
  changes: Schema.Array(RunChange),
  attention: Schema.Array(Run),
});

export interface Activity extends Schema.Schema.Type<typeof Activity> {}

/** One repository's part in an inbox entry, usually a commit. */
export const EntryItem = Schema.Struct({
  repo: RepoName,
  /** What happened there, such as the commit's subject. */
  text: Schema.String,
  sha: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface EntryItem extends Schema.Schema.Type<typeof EntryItem> {}

/**
 * Who put an entry where it is: Upkeep's own call, a rule for its
 * repositories, or you moving it.
 */
export const EntryPlacer = Schema.Literals(["upkeep", "repository", "you"]);

export type EntryPlacer = typeof EntryPlacer.Type;

/**
 * A rule for every inbox entry from a repository: always a version bump, or
 * always worth reading. It holds for an entry when all its repositories
 * have the same rule.
 */
export const InboxRule = Schema.Struct({
  repo: RepoName,
  routine: Schema.Boolean,
  at: Schema.Finite,
});

export interface InboxRule extends Schema.Schema.Type<typeof InboxRule> {}

/**
 * How far a permission prompt's call reaches: it stays on this machine, it
 * reaches somewhere else (a remote, a service, a private repository), or it
 * lands where anyone can see it.
 */
export const PromptReach = Schema.Literals(["local", "external", "public"]);

export type PromptReach = typeof PromptReach.Type;

/** A prompt field older workers don't send, read as none. */
const promptDetail = Schema.NullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
);

/**
 * A permission prompt an OpenCode agent on a worker's machine has waited on
 * for a while: the request, its session, what the agent wants to do, where
 * and how far it reaches, and a short reason for it.
 */
export const PermissionPrompt = Schema.Struct({
  id: Schema.String,
  session: Schema.String,
  /** The session's title, or none when it has none yet. */
  title: Schema.NullOr(Schema.String),
  directory: Schema.String,
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  /** Why the agent asks, from the request or its latest messages, or none. */
  reason: promptDetail,
  /** What the call runs, such as its command line, or none. */
  command: promptDetail,
  /**
   * Where it acts or lands: a path, repository, URL or bucket key, saying so
   * when a path is outside the session's folder. None when it can't be told.
   */
  where: promptDetail,
  /** What reaches beyond this machine, in a line, or none when it can't be told. */
  exposure: promptDetail,
  /** How far it reaches, for the exposure's badge, or none when it can't be told. */
  reach: Schema.NullOr(PromptReach).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** Whether Always is saved; a tool that asks every time saves nothing. */
  savesAlways: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(true)),
  ),
});

export interface PermissionPrompt extends Schema.Schema.Type<
  typeof PermissionPrompt
> {}

/** A prompt's words for its parts, as `a b`, so one that repeats another is found. */
const promptWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[\s._:]+/)
    .filter((word) => word !== "");

/**
 * What a prompt asks for, in a line: its action, with only the resources that
 * add to it, so `gh.write repo_clone a/b` isn't followed by `gh_repo_clone a/b`.
 */
export const promptWants = (
  prompt: Pick<PermissionPrompt, "action" | "resources">,
) => {
  const said = new Set(promptWords(prompt.action));

  const more = prompt.resources.filter(
    (resource) => !promptWords(resource).every((word) => said.has(word)),
  );

  return more.length === 0
    ? prompt.action
    : `${prompt.action}: ${more.join(", ")}`;
};

/** How a permission prompt is answered, as OpenCode's reply takes it. */
export const PromptDecision = Schema.Literals(["once", "always", "reject"]);

export type PromptDecision = typeof PromptDecision.Type;

/**
 * The project OpenCode saves an Always for: the repository a folder belongs
 * to, which is the folder's own name unless it's a Herdr worktree of one.
 */
export const promptProject = (directory: string) => {
  const parts = directory.split("/").filter((part) => part !== "");
  const at = parts.lastIndexOf("worktrees");

  return (at >= 0 ? parts[at + 1] : parts.at(-1)) ?? directory;
};

/**
 * The choices a permission prompt offers; Always is saved for one project, so
 * it says which, and isn't offered for a tool that asks every time.
 */
export const promptChoices = (project: string, savesAlways = true) => ({
  once: "Allow once",
  always: savesAlways ? `Always, in ${project}` : null,
  deny: "Deny",
  note: "Deny with a note",
});

/** An agent's OpenCode session an entry is about, and the worker it's on. */
export const EntrySession = Schema.Struct({
  worker: Schema.String,
  session: Schema.String,
  directory: Schema.String,
  title: Schema.String,
  /** For a permission prompt's entry: the prompt it raises. */
  prompt: Schema.optionalKey(PermissionPrompt),
});

export interface EntrySession extends Schema.Schema.Type<typeof EntrySession> {}

/**
 * One thing in the inbox: the same change across every repository it
 * reached, or something that needs a person. It's unread until it's read,
 * and comes back unread when something is added to it.
 */
export const Entry = Schema.Struct({
  id: Schema.String,
  kind: EntryKind,
  title: Schema.String,
  detail: Schema.NullOr(Schema.String),
  /** Where it points, such as a release's page. */
  url: Schema.NullOr(Schema.String),
  /** For something that needs a person: the job it holds up. */
  job: Schema.NullOr(JobId),
  /** The latest run behind it. */
  run: Schema.NullOr(Schema.String),
  /** The job of that run, while the run is kept. */
  runJob: Schema.NullOr(JobId),
  /** For an agent waiting on you: its session, to open it. */
  session: Schema.NullOr(EntrySession),
  /**
   * The run whose agent left work for you, when its session can ask you in
   * the Plannotator Inbox.
   */
  ask: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** Only routine changes, or moved there, so it's folded away. */
  routine: Schema.Boolean,
  /** Who decided `routine`. */
  placedBy: EntryPlacer,
  /**
   * The doing of the person Upkeep works for: their commits, or a release
   * of theirs with the bumps Upkeep rolled it out with.
   */
  you: Schema.Boolean,
  /** How many times it happened, such as how often a job was parked. */
  count: Schema.Int,
  items: Schema.Array(EntryItem),
  firstAt: Schema.Finite,
  lastAt: Schema.Finite,
  readAt: Schema.NullOr(Schema.Finite),
});

export interface Entry extends Schema.Schema.Type<typeof Entry> {}

/** The prefix of an item that's a fix Upkeep pushed, such as for a release. */
export const fixPrefix = "Fixed: ";

export const isFix = (item: EntryItem) => item.text.startsWith(fixPrefix);

/**
 * Whether an entry is worth reading: not a version bump, and not your own
 * doing, which you already know about, unless Upkeep had to fix something
 * in it or you or a repository rule put it there.
 */
export const worthReading = (entry: Entry) =>
  !entry.routine &&
  (!entry.you || entry.placedBy !== "upkeep" || entry.items.some(isFix));

/**
 * The inbox: every entry that's unread or changed since `since`, newest
 * first. Dismissed and settled entries are left out.
 */
export const Inbox = Schema.Struct({
  since: Schema.Finite,
  entries: Schema.Array(Entry),
});

export interface Inbox extends Schema.Schema.Type<typeof Inbox> {}

/**
 * How a batch of a job that fans out is getting on: its runs, one for each
 * repository, by where they've got to.
 */
export const BatchProgress = Schema.Struct({
  id: Schema.String,
  queuedAt: Schema.Finite,
  total: Schema.Int,
  queued: Schema.Int,
  running: Schema.Int,
  /** Ended as succeeded or skipped. */
  passed: Schema.Int,
  /** Ended any other way, such as failed, being healed or cancelled. */
  failed: Schema.Int,
  /** When its last run ended, or null while any is still to end. */
  finishedAt: Schema.NullOr(Schema.Finite),
});

export interface BatchProgress extends Schema.Schema.Type<
  typeof BatchProgress
> {}

/** A job with its latest run, for a status list. */
export const JobStatus = Schema.Struct({
  ...Job.fields,
  lastRun: Schema.NullOr(Run),
  /** Set while the job is parked. */
  parked: Schema.NullOr(Parked),
  /** Set while the job is paused. */
  paused: Schema.NullOr(Paused),
  /** Heals of its consumers waiting on the heal limit; missing from older servers. */
  waiting: Schema.optionalKey(Schema.Array(WaitingHeal)),
  /** For a machine job: each worker's latest run. Missing from older servers. */
  machines: Schema.optionalKey(Schema.Array(Run)),
  /**
   * For a job that fans out: its latest batch, or null before its first.
   * Missing from older servers.
   */
  batch: Schema.optionalKey(Schema.NullOr(BatchProgress)),
});

export interface JobStatus extends Schema.Schema.Type<typeof JobStatus> {}

/**
 * How Upkeep is as a whole: `ok`, `warning` while anything needs you, or
 * `degraded` while no live worker runs the jobs, as when every one only keeps
 * its own machine current.
 */
export const Health = Schema.Literals(["ok", "warning", "degraded"]);

export type Health = typeof Health.Type;

/** Something that needs you, pointing at where to deal with it. */
export const NeedsYou = Schema.Struct({
  kind: Schema.Literals(["needs", "skill-change", "proposal", "release"]),
  title: Schema.String,
  /**
   * The dashboard page it's on, relative to the dashboard: `runs/<id>`,
   * `jobs/<id>`, `skills`, `releases/<owner>/<name>`, or empty for the inbox.
   */
  path: Schema.String,
  at: Schema.Finite,
  /** For an agent waiting on a permission prompt: it, and the worker it's on, which can answer it. */
  prompt: Schema.optionalKey(
    Schema.Struct({ worker: Schema.String, ...PermissionPrompt.fields }),
  ),
});

export interface NeedsYou extends Schema.Schema.Type<typeof NeedsYou> {}

/**
 * Upkeep's one status, which the CLI, the bar, the OpenCode footer and the
 * dashboard all read, so each shows the same count.
 */
export const Status = Schema.Struct({
  health: Health,
  /** One line saying what needs you, or that nothing does. */
  summary: Schema.String,
  /** What needs you, newest first. */
  needs: Schema.Array(NeedsYou),
  /** The parked jobs, which also show in `needs`. */
  parked: Schema.Array(JobId),
  /** The workers that asked for work in the last half hour. */
  workers: Schema.Array(Schema.String),
  at: Schema.Finite,
});

export interface Status extends Schema.Schema.Type<typeof Status> {}

/**
 * The Omarchy theme a desktop worker runs under: its name, such as `Tokyo
 * Night`, and the text of its `colors.toml`, which the dashboard maps itself.
 */
export const OmarchyTheme = Schema.Struct({
  name: Schema.String,
  colors: Schema.String,
});

export interface OmarchyTheme extends Schema.Schema.Type<typeof OmarchyTheme> {}

/** The latest Omarchy theme a worker sent, or none yet. */
export const DesktopTheme = Schema.Struct({
  theme: Schema.NullOr(OmarchyTheme),
});

export interface DesktopTheme extends Schema.Schema.Type<typeof DesktopTheme> {}

/** Seconds a finished chat item stays open, at most. */
export const maxChatHoldSeconds = 120;

/** Milliseconds a finished chat item takes to close, at most. */
export const maxChatCloseMs = 3000;

/**
 * How the chat shows the agent's work, kept on the server so every device
 * agrees. Every key falls back to its default, so an older or missing record
 * still decodes.
 */
export const ChatSettings = Schema.Struct({
  /** Whether a reasoning block opens while it streams. */
  openThinking: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(true)),
  ),
  /** Whether a tool opens while it runs. */
  openTools: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(true)),
  ),
  /** Seconds a finished item stays open before it closes. */
  holdSeconds: Schema.Finite.check(
    Schema.isBetween({ minimum: 0, maximum: maxChatHoldSeconds }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(30))),
  /** Milliseconds a closing item takes to fold away. */
  closeMs: Schema.Finite.check(
    Schema.isBetween({ minimum: 0, maximum: maxChatCloseMs }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(500))),
});

export type ChatSettings = Schema.Schema.Type<typeof ChatSettings>;

/** The chat settings every key at its default. */
export const defaultChatSettings: ChatSettings = {
  openThinking: true,
  openTools: true,
  holdSeconds: 30,
  closeMs: 500,
};

const decodeChatSettingsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ChatSettings),
);

/**
 * Chat settings read from stored JSON. Keys it lacks take their defaults, and
 * a missing or unreadable record is all defaults.
 */
export const decodeChatSettings = (stored: string | null | undefined) =>
  Option.getOrElse(
    decodeChatSettingsJson(stored ?? "{}"),
    () => defaultChatSettings,
  );

/**
 * The kinds of notification Upkeep sends, each a switch and a close time on
 * every device: running tasks (a Live Update per task), permission prompts,
 * Inbox questions answered from the notification's buttons, then the status
 * updates, off by default: each agent session's running Live Update, blocked
 * sessions, tasks that need you, Needs you items, and Inbox threads with no
 * question to answer from the notification.
 */
export const NotificationCategory = Schema.Literals([
  "runningTasks",
  "prompts",
  "questions",
  "runningWorkers",
  "blockedSessions",
  "needsYouTasks",
  "attention",
  "inboxMessages",
]);

export type NotificationCategory = typeof NotificationCategory.Type;

/** The longest a notification can be set to stay, a day, in minutes. */
export const maxNotificationCloseMinutes = 1440;

/**
 * Whether a device gets one kind of notification, and how many minutes after
 * it arrives it closes itself. A running task's or session's Live Update
 * counts from its last update, and closes at once when the work ends.
 */
export const NotificationRule = Schema.Struct({
  on: Schema.Boolean,
  closeMinutes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: maxNotificationCloseMinutes }),
  ),
});

export interface NotificationRule extends Schema.Schema.Type<
  typeof NotificationRule
> {}

/**
 * Each kind's default: running tasks, prompts and Inbox questions on, the
 * status updates off. What you answer stays 4 hours, a running task 1 hour
 * after its last update, as does a running session, whose update only comes
 * when its title or task changes, and the rest 15 minutes.
 */
export const defaultNotificationRules: Readonly<
  Record<NotificationCategory, NotificationRule>
> = {
  runningTasks: { on: true, closeMinutes: 60 },
  prompts: { on: true, closeMinutes: 240 },
  questions: { on: true, closeMinutes: 240 },
  runningWorkers: { on: false, closeMinutes: 60 },
  blockedSessions: { on: false, closeMinutes: 15 },
  needsYouTasks: { on: false, closeMinutes: 15 },
  attention: { on: false, closeMinutes: 15 },
  inboxMessages: { on: false, closeMinutes: 15 },
};

const ruleOf = (category: NotificationCategory) =>
  NotificationRule.pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed(defaultNotificationRules[category]),
    ),
  );

/**
 * One device's notification settings, kept on the server by the push client
 * id its browser or app keeps, so each device has its own. Every kind falls
 * back to its default, so a device that saved none, or an older record, still
 * decodes.
 */
export const NotificationSettings = Schema.Struct({
  runningTasks: ruleOf("runningTasks"),
  prompts: ruleOf("prompts"),
  questions: ruleOf("questions"),
  runningWorkers: ruleOf("runningWorkers"),
  blockedSessions: ruleOf("blockedSessions"),
  needsYouTasks: ruleOf("needsYouTasks"),
  attention: ruleOf("attention"),
  inboxMessages: ruleOf("inboxMessages"),
});

export type NotificationSettings = Schema.Schema.Type<
  typeof NotificationSettings
>;

/** The notification settings of a device that saved none. */
export const defaultNotificationSettings: NotificationSettings =
  defaultNotificationRules;

const decodeNotificationSettingsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(NotificationSettings),
);

/**
 * Notification settings read from stored JSON. Kinds it lacks take their
 * defaults, and a missing or unreadable record is all defaults.
 */
export const decodeNotificationSettings = (stored: string | null | undefined) =>
  Option.getOrElse(
    decodeNotificationSettingsJson(stored ?? "{}"),
    () => defaultNotificationSettings,
  );

/**
 * The latest check-in on a long turn running on a worker's machine: a line on
 * how it's going, written by a throwaway agent that read its recent messages.
 */
export const CheckIn = Schema.Struct({
  session: Schema.String,
  /** The session's title, or none when it has none yet. */
  title: Schema.NullOr(Schema.String),
  directory: Schema.NullOr(Schema.String),
  /** The open task the session works on; its summary takes the status. */
  task: Schema.NullOr(Schema.String),
  status: Schema.String,
  /** Whether it looked stuck: blocked, looping, a hung tool or no progress. */
  stuck: Schema.Boolean,
  /**
   * Whether a stuck turn needs you: it has no coordinator to wake, so it's
   * raised in Needs you until it's no longer stuck or its turn ends.
   */
  needsYou: Schema.Boolean,
  at: Schema.Number,
});

export interface CheckIn extends Schema.Schema.Type<typeof CheckIn> {}

/**
 * The metadata marking a throwaway check-in session, so it's never checked
 * in on, watched as a worker or listed among the sessions.
 */
export const checkInMetadata = { upkeep: { checkIn: true } } as const;

/** Whether an OpenCode session's metadata marks it as a throwaway check-in session. */
export const isCheckInSession = Schema.is(
  Schema.Struct({ upkeep: Schema.Struct({ checkIn: Schema.Literal(true) }) }),
);

/**
 * The metadata marking a session a job's agent works in, with the run it
 * works for when it's in one, so the server archives it once that run is
 * resolved.
 */
export const jobSessionMetadata = (run: string | null) => ({
  upkeep: run === null ? { job: true } : { job: true, run },
});

/** A job session's metadata, as `jobSessionMetadata` marks it. */
export const JobSessionMetadata = Schema.Struct({
  upkeep: Schema.Struct({
    job: Schema.Literal(true),
    run: Schema.optionalKey(Schema.String),
  }),
});

/** The check-ins on every long turn still running on a worker's machine, replacing the last set. */
export const CheckIns = Schema.Struct({ checkIns: Schema.Array(CheckIn) });

export interface CheckIns extends Schema.Schema.Type<typeof CheckIns> {}

/** Every prompt waiting on a worker's machine, replacing what it sent last. */
export const PermissionPrompts = Schema.Struct({
  prompts: Schema.Array(PermissionPrompt),
});

export interface PermissionPrompts extends Schema.Schema.Type<
  typeof PermissionPrompts
> {}

/**
 * An OpenCode schedule on an agent's session Upkeep started, as its worker
 * last saw it: a prompt the session gets when it wakes, on a timer and,
 * with `condition`, only once a check passes.
 */
export const SessionSchedule = Schema.Struct({
  id: Schema.String,
  session: Schema.String,
  name: Schema.NullOr(Schema.String),
  /** When it wakes, such as `every 5 minutes`, `in 1 hour` or `cron 0 9 * * *`. */
  when: Schema.String,
  /** The check that must pass before it wakes, such as a shell command. */
  condition: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  status: Schema.Literals(["active", "paused", "done"]),
  nextDueAt: Schema.NullOr(Schema.Finite),
  endsAt: Schema.NullOr(Schema.Finite),
  runCount: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.Finite),
  lastOutcome: Schema.NullOr(Schema.String),
});

export interface SessionSchedule extends Schema.Schema.Type<
  typeof SessionSchedule
> {}

/**
 * Every schedule on the sessions a worker's agents ran in, replacing what it
 * sent last.
 */
export const SessionSchedules = Schema.Struct({
  schedules: Schema.Array(SessionSchedule),
});

export interface SessionSchedules extends Schema.Schema.Type<
  typeof SessionSchedules
> {}

/** An agent session on a worker, for it to keep an eye on its schedules. */
export const WorkerSession = Schema.Struct({
  session: Schema.String,
  directory: Schema.String,
});

export interface WorkerSession extends Schema.Schema.Type<
  typeof WorkerSession
> {}

/**
 * The schedules on the agent's session a run worked in, and the worker the
 * session is on, to change them there. Both null when the run had no agent.
 */
export const RunSchedules = Schema.Struct({
  worker: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
  schedules: Schema.Array(SessionSchedule),
});

export interface RunSchedules extends Schema.Schema.Type<typeof RunSchedules> {}

/**
 * A part of the server's state that a change touched: `runs` covers runs and
 * jobs, `log` a run's log, `inbox` the inbox and tracked repositories,
 * `workers` what the workers last said they're set up with, `sessions` an
 * OpenCode session starting or stopping work on any machine, `theme` the
 * desktop's Omarchy theme, `settings` the chat display settings, `releases`
 * the Releases page, `timeline` the
 * Activity page, `schedules` the schedules on agents' sessions,
 * `catch-up` what the Catch up page keeps of its own, `shepherd` the pull
 * requests Shepherd looks after, `attention-detail` an Attention item's
 * page, `tasks` the coordinator's tasks and `plannotator` the connected
 * Plannotator Inboxes.
 */
export const Topic = Schema.Literals([
  "shepherd",
  "tasks",
  "plannotator",
  "runs",
  "log",
  "inbox",
  "attention",
  "attention-detail",
  "catch-up",
  "reports",
  "skills",
  "workers",
  "sessions",
  "theme",
  "settings",
  "releases",
  "timeline",
  "schedules",
]);

export type Topic = typeof Topic.Type;

/**
 * Something changed on the server, for the dashboard to fetch again and a
 * worker waiting on work or a cancel to look again. `run` is the one run it
 * was about, when it was about one, and `pairing` the one connected Inbox.
 */
export const StateChange = Schema.Struct({
  topic: Topic,
  run: Schema.optionalKey(Schema.String),
  pairing: Schema.optionalKey(Schema.String),
});

export interface StateChange extends Schema.Schema.Type<typeof StateChange> {}

export const LogLevel = Schema.Literals(["info", "warn", "error"]);

export type LogLevel = typeof LogLevel.Type;

/** A line a worker sent for a run's log. */
export const LogEntry = Schema.Struct({
  at: Schema.Finite,
  level: LogLevel,
  message: Schema.String,
});

export interface LogEntry extends Schema.Schema.Type<typeof LogEntry> {}

/** A line of a run's log, numbered from 1 in the order it arrived. */
export const LogLine = Schema.Struct({
  seq: Schema.Int,
  ...LogEntry.fields,
});

export interface LogLine extends Schema.Schema.Type<typeof LogLine> {}

/** What an attention item is on GitHub. */
export const AttentionKind = Schema.Literals(["pull", "issue", "notification"]);

export type AttentionKind = typeof AttentionKind.Type;

/**
 * Something GitHub says about an item, which decides its section. Most only
 * come up on your own pull requests and issues.
 */
export const SignalKind = Schema.Literals([
  /** Your review is requested. */
  "review-requested",
  /** A reviewer asked for changes on your pull request. */
  "changes-requested",
  /** Review threads on your pull request someone else spoke last in. */
  "unresolved",
  /** Someone else commented on your item after you. */
  "new-comment",
  /** You were mentioned. */
  "mentioned",
  "failing-checks",
  "conflicts",
  /** The base branch changed files your pull request touches. */
  "base-moved",
  /** Upkeep has a run for the repository that needs a person. */
  "upkeep",
  "approved",
  /**
   * Your pull request can go in and you can merge it: its checks pass, or it
   * has none, with no conflicts, no changes asked for, no required review
   * still to come, and no review waiting on anyone else unless it's approved.
   */
  "ready",
  "draft",
  /** Its notification is unread. */
  "unread",
  /**
   * Someone else's pull request you can merge that only needs your approval:
   * clear to review, and approved, or recommended by Copilot on its latest
   * commit when its author is a maintainer or it closes an issue.
   */
  "approvable",
  /**
   * Someone else's pull request you can merge that's clear to review: its
   * checks pass, with no conflicts, no changes asked for and no open threads.
   */
  "reviewable",
]);

export type SignalKind = typeof SignalKind.Type;

/** A signal as a person reads it. */
export const signalLabel = (kind: SignalKind) =>
  ({
    "review-requested": "review requested",
    "changes-requested": "changes requested",
    unresolved: "unresolved threads",
    "new-comment": "new comment",
    mentioned: "mentioned",
    "failing-checks": "failing checks",
    conflicts: "conflicts",
    "base-moved": "base moved",
    upkeep: "Upkeep needs you",
    approved: "approved",
    ready: "ready to merge",
    draft: "draft",
    unread: "unread",
    approvable: "ready to approve",
    reviewable: "needs review",
  })[kind];

export const Signal = Schema.Struct({
  kind: SignalKind,
  /** More about it, such as how many threads or which check failed. */
  detail: Schema.NullOr(Schema.String),
});

export interface Signal extends Schema.Schema.Type<typeof Signal> {}

/**
 * The shared status labels from timmo001/groundwork's conventions, as they
 * match without case, from what's most pressing to what's put off. An item
 * without one sits between Needs Research and Blocked, which waits on
 * something else, so there's nothing to do on it yet.
 */
export const statusLabels = [
  "needs decision",
  "in progress",
  "ready",
  "planned",
  "needs research",
  "blocked",
  "on hold",
  "future",
] as const;

export type StatusLabel = (typeof statusLabels)[number];

/** An item's status label, the most pressing when it has several. */
export const statusOf = (labels: ReadonlyArray<string>) =>
  statusLabels.find((status) =>
    labels.some((label) => label.toLowerCase() === status),
  ) ?? null;

/** Where an item sits on the Attention page, from its signals and age. */
export const AttentionSection = Schema.Literals([
  "needs-you",
  /** Someone else's pull request that only needs your approval. */
  "approve",
  /**
   * Someone else's pull request clear to review that its write-up says needs
   * a maintainer's call first.
   */
  "decide",
  /** Someone else's pull request that's clear for you to review. */
  "review",
  "blocked",
  "stale",
  "waiting",
  /** Your drafts, and your issues nobody else has taken part in. */
  "backlog",
  "watching",
  /** Pull requests Shepherd looks after, which bring what needs you to the Inbox. */
  "shepherd",
]);

export type AttentionSection = typeof AttentionSection.Type;

/** An item's GitHub notification. */
export const AttentionNotification = Schema.Struct({
  id: Schema.String,
  /** Why GitHub sent it, such as `mention` or `review_requested`. */
  reason: Schema.String,
  unread: Schema.Boolean,
  updatedAt: Schema.Finite,
});

export interface AttentionNotification extends Schema.Schema.Type<
  typeof AttentionNotification
> {}

/**
 * What GitHub's own lists show of a pull request or issue, for a row that
 * reads like them: when it opened, its author's avatar, its comments, its
 * labels' colours, and for a pull request its review and checks.
 */
export const AttentionGitHub = Schema.Struct({
  createdAt: Schema.Finite,
  avatar: Schema.NullOr(Schema.String),
  comments: Schema.Int,
  /** Each label's colour as GitHub keeps it, six hex digits, by name. */
  labelColors: Schema.Record(Schema.String, Schema.String),
  /** GitHub's review decision, such as `APPROVED` or `REVIEW_REQUIRED`. */
  review: Schema.NullOr(Schema.String),
  /** The head commit's checks: those that passed, of how many, and overall. */
  checks: Schema.NullOr(
    Schema.Struct({
      state: Schema.String,
      passed: Schema.Int,
      total: Schema.Int,
    }),
  ),
});

export interface AttentionGitHub extends Schema.Schema.Type<
  typeof AttentionGitHub
> {}

/** One pull request, issue or notification, as a worker found it. */
export const AttentionFound = Schema.Struct({
  /** Its page on GitHub, which it's known by. */
  url: Schema.String,
  kind: AttentionKind,
  repo: RepoName,
  number: Schema.NullOr(Schema.Int),
  title: Schema.String,
  author: Schema.NullOr(Schema.String),
  /** Opened by the person Upkeep works for. */
  yours: Schema.Boolean,
  /** Work rather than personal, from the worker's site patterns. */
  work: Schema.Boolean,
  /**
   * Personal work that touches work, such as an integration you maintain in
   * a work project: shown under Personal, and folded away under Work.
   */
  crossover: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /**
   * Where it comes in the review queue: the place in the worker's priority
   * labels of the first it carries, or null with none.
   */
  priority: Schema.NullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * Its repository's name as the worker's `names` list gives it, such as
   * `Frontend`, which its agent's workspace takes too; null when the list
   * doesn't name it.
   */
  workspace: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** What GitHub's lists show of it; null for a notification. */
  github: Schema.NullOr(AttentionGitHub).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** The person Upkeep works for acted on it last. */
  youActedLast: Schema.Boolean,
  /** Someone other than its author, and not a bot, has taken part. */
  involved: Schema.Boolean,
  /** The latest activity by anyone but a bot. */
  activityAt: Schema.Finite,
  updatedAt: Schema.Finite,
  signals: Schema.Array(Signal),
  /** Its labels' names; empty from a worker older than labels. */
  labels: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  notification: Schema.NullOr(AttentionNotification),
  /** What can change it, so an unchanged item is left alone. */
  fingerprint: Schema.String,
});

export interface AttentionFound extends Schema.Schema.Type<
  typeof AttentionFound
> {}

/**
 * The context agent's one-line read of an item, such as "Waiting on the
 * December release". Until `recheckAt`, or until the item changes, it keeps
 * the item out of Going stale.
 */
export const AttentionNote = Schema.Struct({
  text: Schema.String,
  recheckAt: Schema.NullOr(Schema.Finite),
  /** The item's fingerprint when it was written, so a change shows it's old. */
  fingerprint: Schema.String,
  at: Schema.Finite,
  /**
   * A review write-up's longer read, as markdown: what the pull request
   * does, what its description leaves out, and the question for you.
   */
  detail: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * Whether a review write-up found a maintainer's call is needed before the
   * code is worth reviewing, such as a new feature with no agreed spec.
   */
  decision: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /** The head commit a review write-up read, so a new commit asks again. */
  head: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
});

export interface AttentionNote extends Schema.Schema.Type<
  typeof AttentionNote
> {}

/** An item as the Attention page shows it. */
export const AttentionItem = Schema.Struct({
  ...AttentionFound.fields,
  section: AttentionSection,
  firstSeen: Schema.Finite,
  /** When its signals or fingerprint last moved. */
  changedAt: Schema.Finite,
  /** Out of its section: until anything about it changes, or for good. */
  hidden: Schema.Boolean,
  /**
   * Hidden for good, through changes and after it leaves and comes back.
   * Missing from older servers.
   */
  hiddenForever: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /** The context agent's note, or null before its first. */
  note: Schema.NullOr(AttentionNote),
  /**
   * The Catch up area it falls in, as the page tags and narrows by it, or
   * its repository's own when none takes it. Missing from older servers.
   */
  area: Schema.Struct({ id: Schema.String, name: Schema.String }).pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed({ id: "other", name: "Other" }),
    ),
  ),
  /**
   * For a pull request: it's in a stack with another found here, one's base
   * being the other's branch, so what it waits on comes first in Catch up.
   * Missing from older servers.
   */
  stack: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  /**
   * The ID of the pull request as Shepherd looks after it, unless it's
   * stopped, for a link to its Shepherd page. Missing when Shepherd isn't on
   * it, and from older servers.
   */
  shepherd: Schema.optionalKey(Schema.String),
});

export interface AttentionItem extends Schema.Schema.Type<
  typeof AttentionItem
> {}

/** What moved on an item in one collection, for Since you last looked. */
export const AttentionChange = Schema.Struct({
  url: Schema.String,
  repo: RepoName,
  title: Schema.String,
  at: Schema.Finite,
  /** Each thing that moved, such as `New: failing checks`. */
  what: Schema.Array(Schema.String),
  /** It's closed or merged, or no longer involves you. */
  gone: Schema.Boolean,
});

export interface AttentionChange extends Schema.Schema.Type<
  typeof AttentionChange
> {}

/**
 * A link GitHub keeps between two pull requests or issues, such as a pull
 * request and the issue it closes, an issue and its parent, or a stack.
 */
export const AttentionRelation = Schema.Struct({
  from: Schema.String,
  /** The other page, which may be one that isn't an item itself. */
  to: Schema.String,
});

export interface AttentionRelation extends Schema.Schema.Type<
  typeof AttentionRelation
> {}

/** Something you told the agent about an item, and what it did. */
export const AttentionComment = Schema.Struct({
  id: Schema.String,
  /** The item it's about. */
  url: Schema.String,
  text: Schema.String,
  createdAt: Schema.Finite,
  /** What the agent did about it, once it has. */
  outcome: Schema.NullOr(Schema.String),
  doneAt: Schema.NullOr(Schema.Finite),
});

export interface AttentionComment extends Schema.Schema.Type<
  typeof AttentionComment
> {}

/** A standing instruction for the agent, such as which threads to skip. */
export const AttentionRule = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  /** The comment it came from, or null when written as a rule. */
  comment: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
});

export interface AttentionRule extends Schema.Schema.Type<
  typeof AttentionRule
> {}

/**
 * What a note is for: `upkeep` for Upkeep itself, `attention` for the
 * attention agent, `coordinator` for the coordinator agent's own records, or
 * a repository as `owner/name`.
 */
export const NoteScope = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
);

/** Why an agent thinks a note no longer holds, for you to keep or drop it. */
export const NoteStale = Schema.Struct({
  reason: Schema.String,
  /** The run of the agent that said so, or null when you did. */
  run: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface NoteStale extends Schema.Schema.Type<typeof NoteStale> {}

/**
 * A standing note for the agents working on a repository, on Upkeep or on
 * the Attention page, such as "its end-to-end tests need X running first".
 * The attention agent's rules are notes scoped to `attention`. One past its
 * expiry is kept, but no agent reads it.
 */
export const Note = Schema.Struct({
  id: Schema.String,
  scope: NoteScope,
  text: Schema.String,
  /** The run of the agent that wrote it, or null when you did. */
  run: Schema.NullOr(Schema.String),
  /** The attention comment it came from, for a rule the agent took from one. */
  comment: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  expiresAt: Schema.NullOr(Schema.Finite),
  stale: Schema.NullOr(NoteStale),
});

export interface Note extends Schema.Schema.Type<typeof Note> {}

/** Whether agents still read a note: it has no expiry, or it's still ahead. */
export const noteCurrent = (note: Note, now: number) =>
  note.expiresAt === null || note.expiresAt > now;

/**
 * What a note's scope shows as: Upkeep, the attention agent, the coordinator
 * or the repository.
 */
export const noteScopeName = (scope: string) =>
  Match.value(scope).pipe(
    Match.when("upkeep", () => "Upkeep"),
    Match.when("attention", () => "the attention agent"),
    Match.when("coordinator", () => "the coordinator"),
    Match.orElse(() => scope),
  );

/** The dashboard page a note's scope lives on. */
export const noteScopePath = (scope: string) =>
  Match.value(scope).pipe(
    Match.when("upkeep", () => "jobs"),
    Match.when("attention", () => "attention"),
    Match.when("coordinator", () => "tasks"),
    Match.orElse(
      () => `repos/${scope.split("/").map(encodeURIComponent).join("/")}`,
    ),
  );

/**
 * Where a task stands: the coordinator is `working` on it, it `needs-you`
 * for a decision or a step only you can take, or it ended `done` or `failed`.
 */
export const TaskState = Schema.Literals([
  "working",
  "needs-you",
  "done",
  "failed",
]);

export type TaskState = typeof TaskState.Type;

/** Whether a task has ended, done or failed. */
export const taskEnded = (state: TaskState) =>
  state === "done" || state === "failed";

/**
 * What a task's link points at: a Plannotator Inbox `thread` id, an OpenCode
 * `session` id, an hc terminal's `pane` address (such as `t7`), an `issue` or
 * `pull` request as `owner/repo#123` or its URL, or an Upkeep `run` id.
 */
export const TaskLinkKind = Schema.Literals([
  "thread",
  "session",
  "pane",
  "issue",
  "pull",
  "run",
]);

export type TaskLinkKind = typeof TaskLinkKind.Type;

/** Something that belongs to a task, such as the session working on it. */
export const TaskLink = Schema.Struct({
  kind: TaskLinkKind,
  ref: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  /**
   * The machine a session or pane is on, by its name (matched against hc's
   * machines ignoring case), or null when it's on this one or it doesn't
   * apply.
   */
  machine: Schema.NullOr(Schema.String),
  at: Schema.Finite,
});

export interface TaskLink extends Schema.Schema.Type<typeof TaskLink> {}

/**
 * A piece of work handed to the coordinator agent, which keeps its state
 * as it goes and links what belongs to it: Inbox threads, sessions, panes,
 * issues, pull requests and runs.
 */
export const Task = Schema.Struct({
  id: Schema.String,
  title: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  state: TaskState,
  /** One line on where it stands. */
  summary: Schema.NullOr(Schema.String),
  links: Schema.Array(TaskLink),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  /** When it moved to done or failed, or null while it's open. */
  endedAt: Schema.NullOr(Schema.Finite),
});

export interface Task extends Schema.Schema.Type<typeof Task> {}

/** The Attention page: every item, and what changed since you last looked. */
export const Attention = Schema.Struct({
  items: Schema.Array(AttentionItem),
  comments: Schema.Array(AttentionComment),
  rules: Schema.Array(AttentionRule),
  /** What moved since you last looked, and what went over the last week. */
  changes: Schema.Array(AttentionChange),
  /** Each tracked repository's latest release, and when Upkeep saw it. */
  releases: Schema.Array(
    Schema.Struct({ ...Release.fields, seenAt: Schema.Finite }),
  ),
  /** When you last looked before this visit, or null the first time. */
  since: Schema.NullOr(Schema.Finite),
  /** When a worker last sent what it found, or null before the first. */
  collectedAt: Schema.NullOr(Schema.Finite),
  /**
   * When a refresh can next queue a collection, or null when it can now or
   * one is already waiting or running.
   */
  refreshAt: Schema.NullOr(Schema.Finite),
  /** Whether it's work time, as the worker last said, or null when unknown. */
  workTime: Schema.NullOr(Schema.Boolean),
  /** Days without activity before an item is going stale. */
  staleDays: Schema.Int,
});

export interface Attention extends Schema.Schema.Type<typeof Attention> {}

/** Most changed lines a pull request can have for its page to show the diff. */
export const detailDiffLines = 400;

/** A comment on an item's page: who, their avatar, when, and what, as markdown. */
export const AttentionDetailComment = Schema.Struct({
  author: Schema.NullOr(Schema.String),
  avatar: Schema.NullOr(Schema.String),
  /** Written by a bot, such as a CI report, which the page folds away. */
  bot: Schema.Boolean,
  body: Schema.String,
  at: Schema.Finite,
});

export interface AttentionDetailComment extends Schema.Schema.Type<
  typeof AttentionDetailComment
> {}

/**
 * Everything an Attention item's page shows, as a worker read it from
 * GitHub for one fingerprint of the item: its description, conversation,
 * open review threads, checks, files and, for a small pull request, its diff.
 */
export const AttentionDetail = Schema.Struct({
  url: Schema.String,
  /** The item's fingerprint when it was read, so a change reads it again. */
  fingerprint: Schema.String,
  at: Schema.Finite,
  body: Schema.String,
  /** For a pull request: its branch and the one it merges into. */
  head: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  /** GitHub's `MERGEABLE`, `CONFLICTING` or `UNKNOWN`, for a pull request. */
  mergeable: Schema.NullOr(Schema.String),
  /**
   * The ways its repository lets a pull request merge; missing from a page
   * read before they were, which offers every way.
   */
  mergeMethods: Schema.optionalKey(
    Schema.Array(Schema.Literals(["squash", "merge", "rebase"])),
  ),
  /**
   * How its author stands with the repository, as GitHub says it, such as
   * `MEMBER` or `CONTRIBUTOR`; missing from a page read before it was.
   */
  authorAssociation: Schema.optionalKey(Schema.String),
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
  changedFiles: Schema.NullOr(Schema.Int),
  /** Who a review is asked of, people and teams. */
  reviewers: Schema.Array(Schema.String),
  /** Each reviewer's latest review, with what they said. */
  reviews: Schema.Array(
    Schema.Struct({
      ...AttentionDetailComment.fields,
      /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED` or `DISMISSED`. */
      state: Schema.String,
    }),
  ),
  comments: Schema.Array(AttentionDetailComment),
  /** The review threads still open, with the code they're on. */
  threads: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      line: Schema.NullOr(Schema.Int),
      outdated: Schema.Boolean,
      /** The lines of the diff the thread sits on, as GitHub gives them. */
      hunk: Schema.NullOr(Schema.String),
      comments: Schema.Array(AttentionDetailComment),
    }),
  ),
  /** The head commit's checks, with the end of each failed run's log. */
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.Literals(["passed", "failed", "pending", "skipped"]),
      url: Schema.NullOr(Schema.String),
      log: Schema.NullOr(Schema.String),
    }),
  ),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      additions: Schema.Int,
      deletions: Schema.Int,
    }),
  ),
  /** The unified diff, for a pull request under `detailDiffLines`. */
  diff: Schema.NullOr(Schema.String),
  /**
   * sem-jiff's semantic diff of each changed file it reads, for the page's
   * default view: both whole texts, the patch its operations sit on, the
   * operations and folds as Pierre draws them, and how many operations to
   * read and how many to skim. Files it doesn't read keep the plain diff.
   */
  semantic: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      oldPath: Schema.String,
      oldText: Schema.String,
      newText: Schema.String,
      patch: Schema.String,
      operations: Schema.Array(Schema.Unknown),
      folds: Schema.Array(Schema.Unknown),
      read: Schema.Int,
      skim: Schema.Int,
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** The issues a pull request closes. */
  closes: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      state: Schema.String,
    }),
  ),
});

export interface AttentionDetail extends Schema.Schema.Type<
  typeof AttentionDetail
> {}

/**
 * An item's page as the dashboard reads it: the last detail read, which can
 * be from before the item's last change, and whether a newer one is coming.
 */
export const AttentionDetailState = Schema.Struct({
  detail: Schema.NullOr(AttentionDetail),
  refreshing: Schema.Boolean,
});

export interface AttentionDetailState extends Schema.Schema.Type<
  typeof AttentionDetailState
> {}

/**
 * Whether a URL is on one of these sites: `host/path` matches that path and
 * anything under it, `*.host` any subdomain of it.
 */
export const onSite = (url: string, sites: ReadonlyArray<string>) => {
  const bare = url.replace(/^https?:\/\//, "").toLowerCase();
  const host = bare.split("/")[0] ?? "";

  return sites.some((site) => {
    const pattern = site.toLowerCase();

    if (pattern.startsWith("*.")) {
      const domain = pattern.slice(2);

      return host === domain || host.endsWith(`.${domain}`);
    }

    return (
      bare === pattern ||
      bare.startsWith(`${pattern}/`) ||
      bare.startsWith(`${pattern}#`) ||
      bare.startsWith(`${pattern}?`)
    );
  });
};

/** Which side of your life a Catch up area or section is on. */
export const CatchUpContext = Schema.Literals(["work", "personal"]);

export type CatchUpContext = typeof CatchUpContext.Type;

/**
 * An area as a worker's settings describe it. `checked` says its items need
 * the worker's placement, from their files or the decision model, before
 * they count as in.
 */
export const CatchUpAreaRule = Schema.Struct({
  name: Schema.String,
  context: CatchUpContext,
  repos: Schema.Array(RepoName),
  labels: Schema.Array(Schema.String),
  checked: Schema.Boolean,
});

export interface CatchUpAreaRule extends Schema.Schema.Type<
  typeof CatchUpAreaRule
> {}

/** What the catch-up job sends, so the server sorts live items between runs. */
export const CatchUpRules = Schema.Struct({
  areas: Schema.Array(CatchUpAreaRule),
  /** Sites whose items are work, as `attention.work` gives them. */
  workSites: Schema.Array(Schema.String),
  /** Repositories whose reviews come first in Needs doing now. */
  priorityRepos: Schema.Array(RepoName),
  /** How many repositories use a repository before it's an area of its own. */
  hubAt: Schema.Int,
});

export interface CatchUpRules extends Schema.Schema.Type<typeof CatchUpRules> {}

/** The ID of an area from a worker's settings, from its name. */
export const catchUpAreaId = (name: string) =>
  `area:${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`;

/** An area as the server resolved it, from settings or what uses what. */
export const CatchUpArea = Schema.Struct({
  /** `area:<name>` from settings, or `uses:<repo>` from the consumer graph. */
  id: Schema.String,
  name: Schema.String,
  context: CatchUpContext,
  repos: Schema.Array(RepoName),
  labels: Schema.Array(Schema.String),
  checked: Schema.Boolean,
});

export interface CatchUpArea extends Schema.Schema.Type<typeof CatchUpArea> {}

/**
 * The worker's call on whether one group belongs in one area, from its files
 * or the decision model. A search hit the timeline doesn't have carries its
 * own `subject`, which is all the page shows of it.
 */
export const CatchUpPlacement = Schema.Struct({
  /** The timeline group's key, or a search hit's `owner/repo#123`. */
  key: Schema.String,
  /** The area's ID. */
  area: Schema.String,
  keep: Schema.Boolean,
  /** Such as `touches src/panels/ai` or `73% about AI tasks`. */
  why: Schema.String,
  subject: Schema.NullOr(TimelineSubject),
  at: Schema.Finite,
});

export interface CatchUpPlacement extends Schema.Schema.Type<
  typeof CatchUpPlacement
> {}

/** Something in Needs doing now. */
export const CatchUpNowKind = Schema.Literals([
  "ci-red",
  "revert",
  "job-failed",
  "review-requested",
  "review-received",
]);

export type CatchUpNowKind = typeof CatchUpNowKind.Type;

export const CatchUpNow = Schema.Struct({
  kind: CatchUpNowKind,
  title: Schema.String,
  repo: RepoName,
  url: Schema.String,
  at: Schema.Finite,
  /** One short line, such as `changes requested` or the error's first line. */
  detail: Schema.NullOr(Schema.String),
  /**
   * For a failure, the lines of its error that say what went wrong, for the
   * write-up and an agent to read; the page shows only `detail`.
   */
  excerpt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** The run behind it, for a failure. */
  run: Schema.NullOr(Schema.String),
  /** Others in its stack wait on it. */
  stack: Schema.Boolean,
  /** In one of the priority repositories. */
  priority: Schema.Boolean,
});

export interface CatchUpNow extends Schema.Schema.Type<typeof CatchUpNow> {}

/** How the page and an agent command name a Needs doing now item. */
export const catchUpNowKey = (item: CatchUpNow) => item.run ?? item.url;

/** An issue or pull request, or a lone item, as a Catch up section lists it. */
export const CatchUpGroup = Schema.Struct({
  ...TimelineGroup.fields,
  repo: RepoName,
  /** In a checked area, with no placement from the worker yet. */
  unchecked: Schema.Boolean,
});

export interface CatchUpGroup extends Schema.Schema.Type<typeof CatchUpGroup> {}

/** What Upkeep itself changed in a repository, as one folded line. */
export const CatchUpAutomation = Schema.Struct({
  repo: RepoName,
  count: Schema.Int,
  runs: Schema.Array(Schema.String),
});

export interface CatchUpAutomation extends Schema.Schema.Type<
  typeof CatchUpAutomation
> {}

export const CatchUpSection = Schema.Struct({
  /** The area's ID, `other` or `dependencies`. */
  id: Schema.String,
  title: Schema.String,
  /** Null for Everything else and Dependencies, which take both. */
  context: Schema.NullOr(CatchUpContext),
  kind: Schema.Literals(["area", "other", "dependencies"]),
  groups: Schema.Array(CatchUpGroup),
  automation: Schema.Array(CatchUpAutomation),
  /** Groups the worker's placements left out of this area. */
  dropped: Schema.Int,
});

export interface CatchUpSection extends Schema.Schema.Type<
  typeof CatchUpSection
> {}

/**
 * The Catch up page: what changed since you last caught up, not by you, as
 * Needs doing now and then sections in the order to read them.
 */
export const CatchUp = Schema.Struct({
  /** When each context was last caught up, or null before the first time. */
  marks: Schema.Struct({
    work: Schema.NullOr(Schema.Finite),
    personal: Schema.NullOr(Schema.Finite),
  }),
  /** Where each context's items start: its mark, a picked date, or a week back. */
  from: Schema.Struct({ work: Schema.Finite, personal: Schema.Finite }),
  /** Whether it's work time, as a worker last said, or null when unknown. */
  workTime: Schema.NullOr(Schema.Boolean),
  now: Schema.Array(CatchUpNow),
  sections: Schema.Array(CatchUpSection),
  /** A catch-up run is waiting or running, sorting what isn't checked yet. */
  sorting: Schema.Boolean,
  /** No worker has sent its rules yet, so nothing is sorted into areas. */
  unsorted: Schema.Boolean,
  /** When it was put together, which Caught up marks, so later items stay. */
  at: Schema.Finite,
});

export interface CatchUp extends Schema.Schema.Type<typeof CatchUp> {}
