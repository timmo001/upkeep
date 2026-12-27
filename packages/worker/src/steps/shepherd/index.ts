/**
 * The `shepherd` step: looks after the pull requests handed to it, and only
 * those. `watch` (on a pull request, review or check event) reads one,
 * records what came in and passes what trusted people and checks raised on to
 * `fix` mode, which fixes it: code first, an agent for the rest, and lands
 * each fix by the pull request's setting. `sweep` (hourly) catches up on
 * every pull request, lets go of merged and closed ones, and resumes those
 * held back outside work time; outside work time it reads only those set to
 * `any` hours. The records are the GitHub service's, so any machine can run a
 * pass.
 */
import { Api, GitHub, type GitHubError } from "@timmo001/effect-gh";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { ShepherdEnded } from "@upkeep/api/github/Schema";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  type Finding,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Work } from "@upkeep/api/work/Service";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { AgentRun } from "../../agents/run/AgentRun.ts";
import { CheckRunner } from "../../agents/run/Checks.ts";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { fix, type Fixed } from "./Fix.ts";
import * as PullRequests from "./PullRequests.ts";
import {
  make as makeStore,
  sectionKey,
  ShepherdConfig,
  type ShepherdStore,
  type Tracked,
  waiting,
} from "./Store.ts";

const failed = (message: string) =>
  new StepFailed({ step: "shepherd", message, transient: false });

/** What `check` leaves in a finding's `data` for `act`: who raised an event and whether they're trusted. */
const EventData = Schema.Struct({
  number: Schema.Int,
  author: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  trusted: Schema.Boolean,
  mark: Schema.String,
  branch: Schema.String,
});

const decodeEventData = Schema.decodeUnknownOption(EventData);

/** Findings that aren't events: a pull request to let go, to start watching or to resume, or one with a fix to make. */
const Kind = {
  letGo: "let-go",
  watch: "watch",
  resume: "resume",
  fix: "fix",
} as const;

/** How often a stopped pull request is read to see whether it has ended. */
const stoppedRecheck = 24 * 60 * 60 * 1000;

const FixData = Schema.Struct({
  number: Schema.Int,
  waiting: Schema.Array(Schema.String),
});

const decodeFixData = Schema.decodeUnknownOption(FixData);

const PlaceData = Schema.Struct({
  number: Schema.Int,
  mark: Schema.String,
  branch: Schema.String,
});

const decodePlaceData = Schema.decodeUnknownOption(PlaceData);

const LetGoData = Schema.Struct({
  ...PlaceData.fields,
  ended: ShepherdEnded,
});

const decodeLetGoData = Schema.decodeUnknownOption(LetGoData);

/** Events a firing delivers that change what the head's checks say, which the mark already shows. */
const checkEvents: ReadonlySet<string> = new Set([
  "check_run",
  "check_suite",
  "workflow_run",
  "status",
  "push",
]);

const config = Effect.gen(function* () {
  const workerConfig = yield* WorkerConfig;

  return yield* workerConfig
    .section(sectionKey, ShepherdConfig)
    .pipe(Effect.mapError((error) => failed(error.message)));
});

const target = (
  input: StepInput<"shepherd">,
  context: StepContext,
): { readonly repo: RepoSlug; readonly number: number } | undefined => {
  const repo = input.repo ?? context.bindings.repo;
  const number = input.pr ?? context.bindings.pr;

  return repo === undefined || number === undefined
    ? undefined
    : { repo, number };
};

/** Everything a pass needs: the section, the store and the services every mode uses. */
const setup = Effect.gen(function* () {
  const section = yield* config;
  const store = yield* makeStore(section);

  return { section, store };
});

/** Records that a pull request is left until work time, once. */
const leaveOffHours = Effect.fnUntraced(function* (
  store: ShepherdStore,
  tracked: Tracked,
  context: StepContext,
) {
  if (tracked.record.state === "off-hours" || context.hold) return;

  const runLog = yield* RunLog;

  yield* store.update(tracked, { state: "off-hours" });
  yield* runLog.info(
    `${tracked.record.repo}#${tracked.record.number} keeps to work time, and it isn't: leaving it until it is`,
  );
});

/**
 * Whether a pull request may be read and fixed now: not when its hours say
 * work and it isn't work time, when it becomes `off-hours` and the run log
 * says so. The sweep resumes it once work time is back.
 */
const inHours = Effect.fnUntraced(function* (
  store: ShepherdStore,
  tracked: Tracked,
  context: StepContext,
) {
  if (tracked.hours !== "work") return true;

  const runs = yield* Runs;
  const status = yield* runs.workTime();

  if (status.workTime) return true;

  yield* leaveOffHours(store, tracked, context);

  return false;
});

const clientFor = Effect.fnUntraced(function* (repo: RepoSlug) {
  const access = yield* GitHubAccess;
  const client = yield* access.client({ repo, use: "read" });

  return <A>(
    effect: Effect.Effect<
      A,
      GitHubError | PullRequests.PullRequestMissing,
      GitHub
    >,
  ) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(PullRequests.readFailure),
    );
});

/** The events on a pull request a full read finds that Shepherd hasn't recorded or taken up, and the mark of what was read. */
const freshEvents = Effect.fnUntraced(function* (
  store: ShepherdStore,
  section: ShepherdConfig,
  tracked: Tracked,
  pull: PullRequests.Glance,
) {
  const { repo, number } = tracked.record;
  const read = yield* clientFor(repo);
  const now = yield* Clock.currentTimeMillis;

  const full = yield* read(PullRequests.read(repo, number));
  const trust = yield* read(PullRequests.makeTrust(section.trusted));

  const noticed = yield* read(
    PullRequests.eventsOf(
      repo,
      full,
      DateTime.toEpochMillis(tracked.record.addedAt),
      trust,
      now,
    ),
  );

  const known = new Set([
    ...(yield* store.events(repo, number)).map((event) => event.key),
    ...(tracked.seen.takenUp ?? []),
  ]);

  // The light read's mark, so anything since is read again, with the full
  // read's say on conflicts, as that's what the events came from
  const mark = PullRequests.markOf(
    { ...pull, mergeable: full.mergeable },
    tracked.seen.mark,
  );

  const findings = noticed
    .filter((event) => !known.has(event.key))
    .map((event): Finding => ({
      key: event.key,
      kind: event.kind,
      summary: event.title,
      repo,
      data: {
        number,
        author: event.author,
        url: event.url,
        trusted: event.trusted,
        mark,
        branch: pull.branch,
      },
    }));

  return { findings, mark };
});

/**
 * One pull request's events since the last read: a light read says whether
 * anything moved, then a full read finds what. A firing that's a check's
 * with the mark unchanged finds nothing; anything else, such as a review or
 * a comment, is read in full.
 */
const look = Effect.fnUntraced(function* (
  store: ShepherdStore,
  section: ShepherdConfig,
  tracked: Tracked,
  context: StepContext,
  forced: boolean,
) {
  const current = yield* CurrentRun;
  const { repo, number } = tracked.record;
  const read = yield* clientFor(repo);
  const pull = yield* read(PullRequests.glance(repo, number));

  if (pull.state !== "OPEN") return { pull, findings: [] };

  if (tracked.record.state === "pending" && !context.hold)
    yield* store.update(tracked, { state: "watching" });

  const quiet =
    !forced &&
    Fired.guards.GitHub(current.fired) &&
    checkEvents.has(current.fired.event);

  if (
    quiet &&
    tracked.seen.mark === PullRequests.markOf(pull, tracked.seen.mark)
  )
    return { pull, findings: [] };

  const { findings, mark } = yield* freshEvents(store, section, tracked, pull);

  if (findings.length === 0 && tracked.seen.mark !== mark && !context.hold) {
    const now = yield* Clock.currentTimeMillis;

    yield* store.mark(tracked, mark, now);
  }

  return { pull, findings };
});

// watch

const watchCheck = Effect.fnUntraced(function* (
  input: StepInput<"shepherd">,
  context: StepContext,
) {
  const subject = target(input, context);

  if (subject === undefined) return [];

  const { section, store } = yield* setup;
  const tracked = yield* store.find(subject.repo, subject.number);

  if (tracked === undefined || tracked.record.state === "stopped") return [];

  if (!(yield* inHours(store, tracked, context))) return [];

  return (yield* look(store, section, tracked, context, false)).findings;
});

const isRepo = Schema.is(RepoSlug);

/** Whether a fix is running on a branch, by its claim. */
const fixing = Effect.fnUntraced(function* (repo: RepoSlug, branch: string) {
  const work = yield* Work;
  const claims = yield* work.claims({ repo });

  return claims.find((claim) => claim.branch === branch);
});

const watchAct = Effect.fnUntraced(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const { store } = yield* setup;
  const runLog = yield* RunLog;
  const log = yield* Log;
  const coordinators = yield* Coordinators;
  const trusted: Array<Finding> = [];

  const asked = new Set<string>();

  const marks = new Map<
    string,
    { repo: RepoSlug; number: number; mark: string }
  >();

  let recorded = 0;

  for (const finding of findings) {
    const data = decodeEventData(finding.data);

    if (Option.isNone(data) || finding.repo === undefined) continue;

    const { number, author, url, trusted: isTrusted } = data.value;
    const pr = `${finding.repo}#${number}`;

    if (!marks.has(pr))
      marks.set(pr, { repo: finding.repo, number, mark: data.value.mark });

    if (!context.hold)
      yield* store
        .record({
          key: finding.key,
          repo: finding.repo,
          number,
          kind: "noticed",
          text: finding.summary,
          ...(url !== null && { url }),
          ...(author !== null && { author }),
          trusted: isTrusted,
        })
        .pipe(Effect.ignore);

    recorded += 1;

    if (isTrusted) trusted.push(finding);
    else {
      yield* runLog.info(
        `Noticed, and left alone, from someone Shepherd doesn't act for: ${finding.summary}`,
      );

      if (
        !asked.has(pr) &&
        !context.hold &&
        finding.kind === "review" &&
        finding.summary.includes("asked for changes")
      ) {
        asked.add(pr);

        yield* log
          .append({
            kind: "work",
            text: `${pr} has a review asking for changes from someone Shepherd doesn't act for: ${finding.summary}`,
            notable: true,
            level: "info",
            coordinator: (yield* coordinators.route({ repo: finding.repo }))
              .coordinator,
            key: `shepherd:${finding.key}`,
          })
          .pipe(Effect.ignore);
      }
    }
  }

  if (!context.hold)
    for (const each of marks.values()) {
      const tracked = yield* store.find(each.repo, each.number);

      if (tracked !== undefined) {
        const now = yield* Clock.currentTimeMillis;

        yield* store.mark(tracked, each.mark, now);
      }
    }

  return {
    outcome: recorded === 0 ? "nothing" : "done",
    summary:
      recorded === 0
        ? "Nothing new"
        : `${recorded} new on the pull request, ${trusted.length} for a fix`,
    findings: trusted,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

// fix

const fixCheck = Effect.fnUntraced(function* (
  input: StepInput<"shepherd">,
  context: StepContext,
) {
  const { store } = yield* setup;
  const held = yield* Held;
  const runLog = yield* RunLog;
  const subject = target(input, context);

  const all =
    subject === undefined
      ? yield* store.list(input.repo === undefined ? {} : { repo: input.repo })
      : yield* store
          .find(subject.repo, subject.number)
          .pipe(Effect.map((found) => (found === undefined ? [] : [found])));

  const findings: Array<Finding> = [];

  for (const tracked of all) {
    const { repo, number } = tracked.record;

    if (
      tracked.record.state === "stopped" ||
      tracked.record.state === "pending"
    )
      continue;

    if (!(yield* inHours(store, tracked, context))) continue;

    const events = yield* store.events(repo, number);
    const open = waiting(events, tracked.seen);

    const heldFix = tracked.seen.held;

    const answered =
      heldFix === undefined
        ? false
        : yield* held.get({ held: heldFix.held }).pipe(
            Effect.map((item) => item.state !== "open"),
            Effect.orElseSucceed(() => true),
          );

    if (heldFix !== undefined && !answered) continue;

    if (open.length === 0 && !answered) continue;

    const read = yield* clientFor(repo);
    const pull = yield* read(PullRequests.glance(repo, number));

    if (pull.state !== "OPEN") continue;

    const claim =
      (yield* fixing(repo, pull.branch)) ??
      (pull.fork && isRepo(pull.headRepo)
        ? yield* fixing(pull.headRepo, pull.branch)
        : undefined);

    if (claim !== undefined) {
      yield* runLog.info(
        claim.work === undefined
          ? `A fix is already running on ${pull.branch}`
          : `${pull.branch} is held by other work`,
      );

      continue;
    }

    findings.push({
      key: `${repo}#${number}:fix:${open[0]?.key ?? heldFix?.held ?? "held"}`,
      kind: Kind.fix,
      summary: `${open.length} to fix on ${repo}#${number}`,
      repo,
      data: { number, waiting: open.map((event) => event.key) },
    });
  }

  return findings;
});

const fixAct = Effect.fnUntraced(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const { section, store } = yield* setup;
  const done: Array<Fixed> = [];

  for (const finding of findings) {
    const data = decodeFixData(finding.data);

    if (Option.isNone(data) || finding.repo === undefined) continue;

    const tracked = yield* store.find(finding.repo, data.value.number);

    if (tracked === undefined) continue;

    done.push(
      yield* fix({
        tracked,
        store,
        config: section,
        context,
        waiting: data.value.waiting,
      }),
    );
  }

  const order = ["failed", "held", "done", "nothing"] as const;

  return {
    outcome:
      order.find((each) => done.some((one) => one.outcome === each)) ??
      "nothing",
    summary:
      done.length === 0
        ? "Nothing to fix"
        : done.map((one) => one.summary).join("\n"),
    findings: [],
    outputs: done.flatMap((one) => one.outputs),
    agent: done.some((one) => one.agent),
  } satisfies StepOutcome;
});

// sweep

const sweepCheck = Effect.fnUntraced(function* (
  input: StepInput<"shepherd">,
  context: StepContext,
) {
  const { section, store } = yield* setup;
  const runs = yield* Runs;
  const { workTime } = yield* runs.workTime();
  const findings: Array<Finding> = [];

  for (const tracked of yield* store.list(
    input.repo === undefined ? {} : { repo: input.repo },
  )) {
    const { repo, number, state } = tracked.record;

    // Outside work time only those set to any hours are read at all
    if (!workTime) {
      if (state === "stopped") continue;

      if (tracked.hours !== "any") {
        yield* leaveOffHours(store, tracked, context);
        continue;
      }
    }

    const readPull = clientFor(repo).pipe(
      Effect.flatMap((read) => read(PullRequests.glance(repo, number))),
    );

    let pull: PullRequests.Glance | undefined;

    if (state === "stopped") {
      // A stopped one is read only to see whether it has ended, so a merged
      // or closed one that was stopped before Shepherd removed them goes
      // too, and at most once a day: a failed read counts as checked
      const now = yield* Clock.currentTimeMillis;
      const checked = tracked.seen.checked;

      if (checked !== undefined && now - checked < stoppedRecheck) continue;

      pull = Option.getOrUndefined(yield* Effect.option(readPull));

      if (!context.hold)
        yield* store.update(tracked, {
          seen: Object.assign({}, tracked.seen, { checked: now }),
        });

      if (pull === undefined) continue;
    } else pull = yield* readPull;
    const mark = PullRequests.markOf(pull, tracked.seen.mark);

    if (pull.state !== "OPEN") {
      const ended = pull.state === "MERGED" ? "merged" : "closed";

      findings.push({
        key: `${repo}#${number}:${Kind.letGo}:${pull.state}`,
        kind: Kind.letGo,
        summary: `${repo}#${number} is ${ended}`,
        repo,
        data: { number, mark, branch: pull.branch, ended },
      });

      continue;
    }

    if (state === "stopped") continue;

    if (state === "off-hours")
      findings.push({
        key: `${repo}#${number}:${Kind.resume}:${mark}`,
        kind: Kind.resume,
        summary: `${repo}#${number} is back in its hours`,
        repo,
        data: { number, mark, branch: pull.branch },
      });
    else if (state === "pending")
      findings.push({
        key: `${repo}#${number}:${Kind.watch}:${mark}`,
        kind: Kind.watch,
        summary: `${repo}#${number} has a pull request open`,
        repo,
        data: { number, mark, branch: pull.branch },
      });

    if (tracked.seen.mark !== mark || state === "off-hours")
      findings.push(
        ...(yield* look(store, section, tracked, context, true)).findings,
      );
  }

  return findings;
});

/** Mark notifications about pull requests Shepherd handled, and their workflow runs', done as him. */
const clearNotifications = Effect.fnUntraced(function* (
  handled: ReadonlyArray<{
    readonly repo: RepoSlug;
    readonly number: number;
    readonly branch?: string;
  }>,
) {
  if (handled.length === 0) return;

  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const user = yield* access.asUser();

  const Thread = Schema.Struct({
    id: Schema.String,
    repository: Schema.Struct({ full_name: Schema.String }),
    subject: Schema.Struct({
      title: Schema.String,
      type: Schema.String,
      url: Schema.NullOr(Schema.String),
    }),
  });

  const threads = yield* Api.json(
    { endpoint: "notifications", method: "GET", query: { per_page: 50 } },
    Schema.Array(Thread),
  ).pipe(
    Effect.provideService(GitHub, user),
    Effect.orElseSucceed(() => []),
  );

  const ours = threads.filter((thread) =>
    handled.some((each) => {
      if (thread.repository.full_name.toLowerCase() !== each.repo.toLowerCase())
        return false;

      if (thread.subject.type === "PullRequest")
        return thread.subject.url?.endsWith(`/pulls/${each.number}`) === true;

      return (
        each.branch !== undefined &&
        thread.subject.type === "CheckSuite" &&
        thread.subject.title.includes(` for ${each.branch} branch`)
      );
    }),
  );

  for (const thread of ours)
    yield* Api.empty({
      endpoint: `notifications/threads/${thread.id}`,
      method: "PATCH",
    }).pipe(
      Effect.provideService(GitHub, user),
      Effect.tap(() => runLog.info(`Marked "${thread.subject.title}" done`)),
      Effect.ignore,
    );
});

const sweepAct = Effect.fnUntraced(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const { store } = yield* setup;
  const checkouts = yield* Checkouts;
  const runLog = yield* RunLog;
  const events: Array<Finding> = [];

  const handled: Array<{
    readonly repo: RepoSlug;
    readonly number: number;
    readonly branch: string;
  }> = [];

  let letGo = 0;
  let resumed = 0;

  for (const finding of findings) {
    if (finding.repo === undefined) continue;

    const place = decodePlaceData(finding.data);
    const eventData = decodeEventData(finding.data);

    const where = Option.isSome(place)
      ? place.value
      : Option.isSome(eventData)
        ? eventData.value
        : undefined;

    if (where === undefined) continue;

    const { number } = where;

    handled.push({ repo: finding.repo, number, branch: where.branch });

    const tracked = yield* store.find(finding.repo, number);

    if (tracked === undefined) continue;

    if (finding.kind === Kind.letGo) {
      const gone = decodeLetGoData(finding.data);

      if (context.hold || Option.isNone(gone)) continue;

      const heldFix = tracked.seen.held;

      if (heldFix !== undefined)
        yield* checkouts
          .open(heldFix.worktree)
          .pipe(Effect.flatMap(checkouts.release), Effect.ignore);

      // The server drops the record and says so in the Log; stopping by hand
      // (`shepherdStop`) is the person's and keeps it listed
      yield* store.remove(tracked, gone.value.ended);
      yield* runLog.info(
        `Let go of ${finding.repo}#${number}: ${finding.summary}`,
      );
      letGo += 1;
    } else if (finding.kind === Kind.resume || finding.kind === Kind.watch) {
      if (!context.hold) yield* store.update(tracked, { state: "watching" });

      resumed += 1;
    } else events.push(finding);
  }

  const acted =
    events.length === 0 ? undefined : yield* watchAct(events, context);

  if (!context.hold) yield* clearNotifications(handled);

  return {
    outcome: letGo + resumed === 0 && acted === undefined ? "nothing" : "done",
    summary: `Let go of ${letGo}, resumed ${resumed}${acted === undefined ? "" : `, ${acted.summary}`}`,
    findings: acted?.findings ?? [],
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const check = (input: StepInput<"shepherd">, context: StepContext) => {
  switch (input.mode) {
    case "watch":
      return watchCheck(input, context);
    case "fix":
      return fixCheck(input, context);
    case "sweep":
      return sweepCheck(input, context);
  }
};

export const act = (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"shepherd">,
  context: StepContext,
) => {
  switch (input.mode) {
    case "watch":
      return watchAct(findings, context);
    case "fix":
      return fixAct(findings, context);
    case "sweep":
      return sweepAct(findings, context);
  }
};

export const step = defineStep<
  "shepherd",
  | AgentRun
  | CheckRunner
  | Checkouts
  | ChildProcessSpawner.ChildProcessSpawner
  | Coordinators
  | CurrentRun
  | FileSystem.FileSystem
  | GitHubAccess
  | GitHubRecords
  | Held
  | Inbox
  | Log
  | Path.Path
  | RunLog
  | Runs
  | Work
  | WorkerConfig
>({ id: "shepherd", check, act });
