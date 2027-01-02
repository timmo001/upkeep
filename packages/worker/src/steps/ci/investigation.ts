/**
 * One investigation per commit. The first run with a red finding on a commit
 * claims it in the step's state; a later run joins it while it's open, which
 * is while its run is under way or an item its agent made still waits: the new
 * findings go into the record, and the agent already on it is told. Findings
 * that join before the claiming run has passed its own on travel with them.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { type RepoSlug, RunId, type SessionId } from "@upkeep/api/ids";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Finding, type StepContext } from "@upkeep/api/steps";
import { Data, Duration, Effect, Option, Schema, Semaphore } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";

/** How often a run looks again for the investigator of the run it's joining. */
export const lookAgain = Duration.seconds(10);

/** After this many looks with no investigator, the run takes the commit over. */
export const looks = 60;

const Investigation = Schema.Struct({
  sha: Schema.String,
  run: RunId,
  /** The run has passed its findings on, so nothing added now travels with them. */
  handed: Schema.Boolean,
  findings: Schema.Array(Finding),
});

type Investigation = typeof Investigation.Type;

const keyOf = (repo: RepoSlug) => `investigation/${repo}`;

/** The record is read and written by one run at a time on this worker. */
const lock = Semaphore.makeUnsafe(1);

/** `findings`, then those of `more` under another key. */
const merged = (
  findings: ReadonlyArray<Finding>,
  more: ReadonlyArray<Finding>,
) => [
  ...findings,
  ...more.filter((each) => findings.every((one) => one.key !== each.key)),
];

type Where = Data.TaggedEnum<{
  /** Over, so the next failure starts a new one. */
  Finished: {};
  /** Under way, with no agent session yet. */
  Preparing: {};
  Working: { readonly session: SessionId };
  /** The run ended, and what its agent made still waits. */
  Waiting: { readonly session: SessionId };
}>;

const Where = Data.taggedEnum<Where>();

const whereIs = Effect.fnUntraced(function* (run: RunId) {
  const runs = yield* Runs;

  const going = yield* runs.get({ run }).pipe(
    Effect.as(true),
    Effect.catchTag("RunNotFound", () => Effect.succeed(false)),
  );

  if (!going) {
    const held = yield* Held;

    const items = yield* held.list({
      states: ["open"],
      kinds: ["review", "decision"],
      area: "all",
    });

    const session = items.find((item) => item.about.run === run)?.about.session;

    return session === undefined
      ? Where.Finished()
      : Where.Waiting({ session });
  }

  const sessions = yield* Sessions;

  const made = (yield* sessions.list({ run })).filter(
    (session) => session.role !== "reviewer",
  );

  const working = made.find((session) => session.state !== "ended");

  if (working !== undefined) return Where.Working({ session: working.id });

  return made.length === 0 ? Where.Preparing() : Where.Finished();
});

const Detail = Schema.Struct({
  url: Schema.String,
  jobs: Schema.Array(
    Schema.Struct({ name: Schema.String, steps: Schema.Array(Schema.String) }),
  ),
  logTail: Schema.String,
});

const decodeDetail = Schema.decodeUnknownOption(Detail);

const describe = (finding: Finding) => {
  const detail = decodeDetail(finding.data);

  if (Option.isNone(detail)) return finding.summary;

  const { url, jobs, logTail } = detail.value;

  return [
    finding.summary,
    url,
    ...jobs.map((job) => `- ${job.name}: ${job.steps.join(", ")}`),
    "```",
    logTail,
    "```",
  ].join("\n");
};

const message = (
  repo: RepoSlug,
  sha: string,
  findings: ReadonlyArray<Finding>,
  waiting: boolean,
) =>
  [
    `More failed on ${repo} at ${sha.slice(0, 7)}, the commit you're looking into.`,
    ...findings.map(describe),
    waiting
      ? "What you made is still waiting for the user. Look into this as well and say here whether it changes your answer, without committing or changing anything until they've answered."
      : "Look into this as well. Your final outcome block covers every failed workflow.",
  ].join("\n\n");

/** Tells the investigator; false when its session can't be told. */
const tell = Effect.fnUntraced(function* (session: SessionId, text: string) {
  const sessions = yield* Sessions;
  const runLog = yield* RunLog;

  return yield* sessions.wake({ session, reason: "check", message: text }).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      runLog
        .warn(`Couldn't tell ${session}: ${error._tag}`)
        .pipe(Effect.as(false)),
    ),
  );
});

export type Claim = Data.TaggedEnum<{
  /** This run investigates. */
  Mine: {};
  /** `run` has it, and `added` is what it didn't know yet. */
  Joined: { readonly run: RunId; readonly added: ReadonlyArray<Finding> };
}>;

export const Claim = Data.taggedEnum<Claim>();

/** Whether the commit has already gone to an investigator. */
export const investigated = Effect.fn("ci.investigated")(function* (
  repo: RepoSlug,
  sha: string,
) {
  const state = yield* StepState;
  const found = yield* state.get(keyOf(repo), Investigation);

  return Option.isSome(found) && found.value.sha === sha;
});

/** Joins the commit's open investigation, or claims it for this run. */
export const claim = Effect.fn("ci.claim")(function* (
  repo: RepoSlug,
  sha: string,
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const state = yield* StepState;
  const key = keyOf(repo);

  const mine = (record: Investigation) =>
    state.set(key, Investigation, record).pipe(Effect.as<Claim>(Claim.Mine()));

  const fresh: Investigation = {
    sha,
    run: context.run,
    handed: false,
    findings,
  };

  const look = (last: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        const found = yield* state.get(key, Investigation);

        if (Option.isNone(found) || found.value.sha !== sha)
          return Option.some(yield* mine(fresh));

        const record = found.value;

        // The same run again, such as after a restart: what joined it stays
        if (record.run === context.run)
          return Option.some(
            yield* mine({
              ...record,
              findings: merged(findings, record.findings),
            }),
          );

        const where = yield* whereIs(record.run);

        if (Where.$is("Finished")(where))
          return Option.some(yield* mine(fresh));

        if (Where.$is("Preparing")(where) && record.handed)
          return last ? Option.some(yield* mine(fresh)) : Option.none<Claim>();

        const added = findings.filter((each) =>
          record.findings.every((one) => one.key !== each.key),
        );

        if (added.length > 0) {
          if (
            Where.$is("Working")(where) &&
            !(yield* tell(where.session, message(repo, sha, added, false)))
          )
            return Option.some(yield* mine(fresh));

          // An item that still waits is open whether or not its session can be told
          if (Where.$is("Waiting")(where))
            yield* tell(where.session, message(repo, sha, added, true));

          yield* state.set(key, Investigation, {
            ...record,
            findings: merged(record.findings, added),
          });
        }

        return Option.some<Claim>(Claim.Joined({ run: record.run, added }));
      }),
    );

  for (let left = looks; left > 0; left--) {
    const settled = yield* look(left === 1);

    if (Option.isSome(settled)) return settled.value;

    yield* Effect.sleep(lookAgain);
  }

  return Claim.Mine();
});

/** The findings this run's agent gets: its own and those that joined meanwhile. */
export const handOver = Effect.fn("ci.handOver")(function* (
  repo: RepoSlug,
  sha: string,
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const state = yield* StepState;
  const key = keyOf(repo);

  return yield* lock.withPermit(
    Effect.gen(function* () {
      const found = yield* state.get(key, Investigation);

      if (
        Option.isNone(found) ||
        found.value.run !== context.run ||
        found.value.sha !== sha
      )
        return findings;

      const all = merged(findings, found.value.findings);

      yield* state.set(key, Investigation, {
        ...found.value,
        handed: true,
        findings: all,
      });

      return all;
    }),
  );
});
