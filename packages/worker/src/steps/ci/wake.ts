/**
 * Who hears that a commit failed: the agent that recorded a check on it, else
 * the repository's coordinator. A commit by a run or a bot goes to neither,
 * and neither does one an investigator already has. One wake per commit: it's
 * written down as not sent, then as sent once the server answers, so a run
 * started again before that answer sends it again. It's taken back when it
 * can't be delivered, and once nothing on the commit is failing any more.
 */
import { Service as Checks } from "@upkeep/api/checks/Service";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import {
  type MachineId,
  type RepoSlug,
  RunId,
  type SessionId,
  type Sha,
} from "@upkeep/api/ids";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import type { StepContext } from "@upkeep/api/steps";
import {
  Cause,
  DateTime,
  Effect,
  Option,
  Predicate,
  Schema,
  Semaphore,
} from "effect";
import { material } from "../../agents/run/Prompt.ts";
import { runOf } from "../../checkouts/trailer.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { investigated } from "./investigation.ts";

/** The commit as GitHub has it, for who made it. */
export const Commit = Schema.Struct({
  sha: Schema.String,
  commit: Schema.optionalKey(
    Schema.Struct({
      message: Schema.String,
      author: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ name: Schema.String })),
      ),
    }),
  ),
  author: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        login: Schema.String,
        type: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const botName = /\[bot\]$/i;
const botCredit = /^co-authored-by:[^<]*\[bot\]\s*</im;

/** Whether a run or a bot made the commit: a run's trailer, or a bot as author or co-author. */
export const automated = ({ commit, author }: typeof Commit.Type) =>
  runOf(commit?.message ?? "") !== undefined ||
  botCredit.test(commit?.message ?? "") ||
  botName.test(commit?.author?.name ?? "") ||
  botName.test(author?.login ?? "") ||
  author?.type === "Bot";

/** What only a wake says, left off what an agent after the step gets. */
export const ForWake = Schema.Struct({
  /** A run or a bot made the commit, so nobody is woken. */
  automated: Schema.Boolean,
  /** The workflows still running on the commit. */
  running: Schema.Array(Schema.String),
  /** The end of each failed job's log, in the order of the jobs. */
  logs: Schema.Array(Schema.String),
});

export interface Failure {
  readonly workflow: string;
  readonly url: string;
  readonly jobs: ReadonlyArray<{
    readonly name: string;
    readonly steps: ReadonlyArray<string>;
  }>;
  readonly wake?: typeof ForWake.Type | undefined;
}

export interface Woke {
  /** Who, in words, for the Log. */
  readonly who: string;
  /** An earlier run woke them, so this one's failures reach nobody. */
  readonly later: boolean;
}

const Woken = Schema.Struct({
  sha: Schema.String,
  run: RunId,
  who: Schema.String,
  /** Whether the server answered the wake. Entries without it were sent. */
  sent: Schema.optionalKey(Schema.Boolean),
});

const keyOf = (repo: RepoSlug) => `woken/${repo}`;

/** One run at a time on this worker decides and sends, so two make one wake. */
const lock = Semaphore.makeUnsafe(1);

interface Target {
  readonly session: SessionId;
  readonly who: string;
  /** Why it's them, after "CI failed on …". */
  readonly why: string;
}

/**
 * Whether the machine is connected. A wake for one that's off only waits on the
 * server, which answers as if it had gone. A question that fails counts as no,
 * so the next in line is tried rather than trusting a wake nobody may get.
 */
const connected = Effect.fnUntraced(function* (machine: MachineId) {
  const machines = yield* Machines;

  return yield* machines.get({ machine }).pipe(
    Effect.map((found) => found.connected),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(false),
    ),
  );
});

/** Who to try, first to last, of those whose machine is connected. */
const inLine = Effect.fnUntraced(function* (repo: RepoSlug, sha: Sha) {
  const checks = yield* Checks;
  const sessions = yield* Sessions;
  const coordinators = yield* Coordinators;
  const line: Array<Target> = [];

  const recorded = new Set(
    (yield* checks.list({ repo, commit: sha, limit: 200 })).flatMap(
      ({ ran }) => (Predicate.isTagged(ran, "Session") ? [ran.session] : []),
    ),
  );

  const found = yield* Effect.forEach(recorded, (session) =>
    sessions.get({ session }).pipe(Effect.option),
  );

  const newest = found
    .flatMap(Option.toArray)
    .filter(
      (session) =>
        session.state !== "ended" &&
        session.noMessages === undefined &&
        session.role !== "reviewer" &&
        session.role !== "researcher",
    )
    .toSorted(
      (a, b) =>
        DateTime.toEpochMillis(b.startedAt) -
        DateTime.toEpochMillis(a.startedAt),
    );

  const agent = Option.getOrUndefined(
    yield* Effect.findFirst(newest, (session) => connected(session.machine)),
  );

  if (agent !== undefined)
    line.push({
      session: agent.id,
      who: `the agent ${agent.title} (${agent.id})`,
      why: "a commit you recorded a check on",
    });

  const routed = yield* coordinators.route({ repo });

  // Being routed to General because nobody claims it isn't having a coordinator
  if (routed.by === "general") return line;

  const own = yield* coordinators
    .get({ coordinator: routed.coordinator })
    .pipe(Effect.option);

  if (
    Option.isNone(own) ||
    own.value.session === undefined ||
    own.value.session === agent?.id
  )
    return line;

  const current = yield* sessions
    .get({ session: own.value.session })
    .pipe(Effect.option);

  if (Option.isNone(current) || !(yield* connected(current.value.machine)))
    return line;

  line.push({
    session: own.value.session,
    who: `the ${own.value.name} coordinator`,
    why: "a repository you coordinate, and no agent that checked the commit could be told",
  });

  return line;
});

const describe = (failure: Failure) =>
  [
    `${failure.workflow}: ${failure.url}`,
    ...failure.jobs.map((job, index) =>
      [
        `- ${job.name}: ${job.steps.join(", ")}`,
        "```",
        failure.wake?.logs[index] ?? "",
        "```",
      ].join("\n"),
    ),
  ].join("\n");

const message = (
  repo: RepoSlug,
  sha: string,
  failures: ReadonlyArray<Failure>,
  why: string,
) => {
  const text = failures.map(describe).join("\n\n");
  const outside = material(text);

  const running = [
    ...new Set(failures.flatMap((each) => each.wake?.running ?? [])),
  ];

  return [
    `CI failed on ${repo} at ${sha.slice(0, 7)}, ${why}.`,
    outside.note,
    [outside.open, text, outside.close].join("\n"),
    running.length === 0
      ? "Nothing else is still running on this commit."
      : `Still running on this commit: ${running.join(", ")}.`,
    "No second wake comes while this commit is failing, so look at how its other workflows end yourself. Fix it, or say who will.",
  ].join("\n\n");
};

/** Sends it; false when it can't be delivered. */
const send = Effect.fnUntraced(function* (session: SessionId, text: string) {
  const sessions = yield* Sessions;
  const runLog = yield* RunLog;

  return yield* sessions.wake({ session, reason: "check", message: text }).pipe(
    Effect.as(true),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : runLog
            .warn(`Couldn't wake ${session}: ${Cause.pretty(cause)}`)
            .pipe(Effect.as(false)),
    ),
  );
});

/** Takes back the commit's wake, so its next failure wakes someone again. */
export const forget = Effect.fn("ci.forgetWake")(function* (
  repo: RepoSlug,
  sha: Sha,
) {
  const state = yield* StepState;
  const key = keyOf(repo);

  yield* lock.withPermit(
    Effect.gen(function* () {
      const found = yield* state.get(key, Woken);

      if (Option.isSome(found) && found.value.sha === sha)
        yield* state.remove(key);
    }),
  );
});

/** Wakes whoever made the commit; none when it's an investigator's to look into. */
export const wake = Effect.fn("ci.wake")(function* (
  repo: RepoSlug,
  sha: Sha,
  failures: ReadonlyArray<Failure>,
  context: StepContext,
) {
  const state = yield* StepState;
  const key = keyOf(repo);

  return yield* lock.withPermit(
    Effect.gen(function* () {
      const found = yield* state.get(key, Woken);

      if (
        Option.isSome(found) &&
        found.value.sha === sha &&
        found.value.sent !== false
      )
        return Option.some<Woke>({
          who: found.value.who,
          later: found.value.run !== context.run,
        });

      if (
        (yield* investigated(repo, sha)) ||
        failures.some((each) => each.wake?.automated !== false)
      )
        return Option.none<Woke>();

      for (const target of yield* inLine(repo, sha)) {
        const entry = { sha, run: context.run, who: target.who };

        yield* state.set(key, Woken, { ...entry, sent: false });

        if (
          yield* send(target.session, message(repo, sha, failures, target.why))
        ) {
          yield* state.set(key, Woken, { ...entry, sent: true });

          return Option.some<Woke>({ who: target.who, later: false });
        }

        yield* state.remove(key);
      }

      return Option.none<Woke>();
    }),
  );
});
