/**
 * The `heal` step: what a failed run needs, the script check in front of the
 * investigator in the `heal` automation. It reads the `automation.failed`
 * event the run was fired by and decides with `@upkeep/api/runs/heal`: a lost
 * lease or a rate limit is retried once by replaying the firing; a missing
 * token, permission or tool parks the repository for that automation for 24
 * hours and holds a failure naming what's missing; a failure already open for
 * the same automation, repository and cause gets a line in the Log, not a
 * second item; anything else goes to the `agent` step after it as a finding.
 * Under `hold` (Try it) nothing is retried, parked or held.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { RunId } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  Cause,
  classify,
  decide,
  FailedRun,
  firingKey,
  missing,
  parkSubject,
  Plan,
  signatureOf,
  signatureSubject,
  subjectOf,
} from "@upkeep/api/runs/heal";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  type Finding,
  Output,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Clock, DateTime, Effect, Option, Result, Schema } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";

const parkFor = 24 * 60 * 60 * 1000;
const retriedFor = 7 * 24 * 60 * 60 * 1000;

const retriedPrefix = "retried/";
const seenPrefix = "seen/";

const Retried = Schema.Struct({ at: Schema.Finite });

/** The heal run that last took a subject, whose held failures say whether it's still open. */
const Seen = Schema.Struct({ run: RunId });

/** What a finding carries from the check to the act and the investigator. */
const Data = Schema.Struct({
  plan: Plan,
  cause: Cause,
  subject: Schema.NonEmptyString,
  /** The same error from any of the coordinator's automations. */
  sameError: Schema.NonEmptyString,
  /** A failure for this subject is still open. */
  open: Schema.Boolean,
  failed: FailedRun,
});

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);
const decodeFailed = Schema.decodeUnknownOption(FailedRun);

const where = (repo: string | undefined) =>
  repo === undefined ? "" : ` on ${repo}`;

export const check = Effect.fn("heal.check")(function* (
  _input: StepInput<"heal">,
  context: StepContext,
) {
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const held = yield* Held;

  const failed = decodeFailed(context.bindings.payload);

  if (Option.isNone(failed)) {
    yield* runLog.info("Nothing failed: this wasn't fired by a failed run");

    return [];
  }

  const { repo } = context.bindings;
  const { automation, fired, run, summary, title } = failed.value;
  const cause = classify(summary);
  const subject = subjectOf({ automation, repo, cause });

  const sameError = signatureSubject({
    coordinator: failed.value.coordinator,
    cause,
    signature: signatureOf(summary),
  });

  const retried = Option.isSome(
    yield* state.get(
      `${retriedPrefix}${firingKey(automation, fired)}`,
      Retried,
    ),
  );

  const failures = yield* held.list({ kinds: ["failure"], states: ["open"] });

  // The same automation and cause, or the same error from any of the
  // coordinator's automations, is one decision
  const open = (yield* Effect.forEach([subject, sameError], (each) =>
    state.get(`${seenPrefix}${each}`, Seen),
  )).some(
    (seen) =>
      Option.isSome(seen) &&
      failures.some((item) => item.about.run === seen.value.run),
  );

  const plan = decide({ cause, fired, retried, open });

  if (plan === "nothing") {
    yield* runLog.info(
      `${title}${where(repo)} failed from a firing a heal leaves alone`,
    );

    return [];
  }

  yield* runLog.info(`${title}${where(repo)}: ${cause}, so ${plan}`);

  return [
    {
      key: `heal:${run}`,
      kind: plan,
      summary: `${title} failed${where(repo)}: ${summary}`,
      ...(repo !== undefined && { repo }),
      data: encodeData({
        plan,
        cause,
        subject,
        sameError,
        open,
        failed: failed.value,
      }),
    } satisfies Finding,
  ];
});

const outcome = (
  result: StepOutcome["outcome"],
  summary: string,
  extra: Partial<StepOutcome> = {},
): StepOutcome => ({
  outcome: result,
  summary,
  findings: [],
  outputs: [],
  agent: false,
  ...extra,
});

export const act = Effect.fn("heal.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"heal">,
  context: StepContext,
) {
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const held = yield* Held;
  const runs = yield* Runs;
  const log = yield* Log;

  const outcomes: Array<StepOutcome> = [];

  for (const finding of findings) {
    const data = decodeData(finding.data);

    if (Option.isNone(data)) continue;

    const { plan, cause, subject, sameError, open, failed } = data.value;
    const repo = finding.repo;
    const what = `${failed.title}${where(repo)}`;

    const note = (text: string, notable: boolean) =>
      log.append({
        key: `${context.run}:heal:${plan}`,
        kind: "run",
        text,
        notable,
        level: "warn",
        coordinator: context.coordinator,
        run: context.run,
        automation: failed.automation,
      });

    const markSeen = Effect.forEach([subject, sameError], (each) =>
      state.set(`${seenPrefix}${each}`, Seen, { run: context.run }),
    );

    if (context.hold) {
      yield* runLog.warn(`Under hold, so a ${plan} for ${what} is only said`);
      outcomes.push(outcome("nothing", `Would ${plan} ${what}`));

      continue;
    }

    const now = yield* Clock.currentTimeMillis;

    if (plan === "retry") {
      yield* state.set(
        `${retriedPrefix}${firingKey(failed.automation, failed.fired)}`,
        Retried,
        { at: now },
      );

      for (const old of yield* state.list(retriedPrefix, Retried))
        if (now - old.value.at > retriedFor) yield* state.remove(old.key);

      const queued = yield* runs
        .queue({ automation: failed.automation, fired: failed.fired })
        .pipe(Effect.result);

      const said = Result.match(queued, {
        onFailure: (error) =>
          `${what} couldn't be retried after ${cause}: ${error._tag}`,
        onSuccess: (result) =>
          `Retrying ${what} once after ${cause}: ${result.decision._tag}`,
      });

      yield* note(said, true);
      yield* runLog.info(said);
      outcomes.push(outcome("done", said));
    } else if (plan === "park") {
      if (repo !== undefined) {
        yield* runs.park({
          repo,
          automation: failed.automation,
          reason: `${cause}: ${failed.summary}`.slice(0, 300),
          until: DateTime.makeUnsafe(now + parkFor),
        });

        yield* runLog.warn(`Parked ${repo} for ${failed.title} for 24 hours`);
      }

      if (open) {
        const said = `${what} needs ${missing[cause]} again, and a failure for it is already held`;

        yield* note(said, false);
        outcomes.push(outcome("nothing", said));
      } else {
        yield* markSeen;
        const title = `${failed.title} can't run${where(repo)}: it needs ${missing[cause]}`;

        const summary = [
          `${what} failed: ${failed.summary}`,
          repo === undefined
            ? "It has no repository, so nothing is parked."
            : `${repo} is parked for ${failed.title} for 24 hours, so it won't keep failing.`,
          `What's missing is ${missing[cause]}. Give it, then ${repo === undefined ? "let the automation run again" : "press Retry now to lift the park, so it runs on its next firing"}.`,
        ].join("\n\n");

        const item = yield* held.hold({
          key: `heal:${failed.run}`,
          kind: "failure",
          coordinator: context.coordinator,
          title,
          summary,
          choices:
            repo === undefined
              ? []
              : [
                  { id: "unpark-retry", label: "Retry now" },
                  { id: "keep-parked", label: "Keep it parked" },
                ],
          about: {
            run: context.run,
            ...(repo !== undefined && {
              repo,
              subject: parkSubject(failed.automation),
            }),
          },
        });

        outcomes.push(
          outcome("held", `Held: ${title}`, {
            outputs: [
              Output.cases.Held.make({ held: item.id, title, summary }),
            ],
          }),
        );
      }
    } else if (plan === "attach") {
      const said = `${what} failed again with ${cause}: ${failed.summary.slice(0, 200)} (a failure for it is already held)`;

      yield* note(said, false);
      yield* runLog.info(said);
      outcomes.push(outcome("nothing", said));
    } else if (plan === "investigate") {
      yield* markSeen;
      outcomes.push(
        outcome("done", `Sending ${what} to an investigator`, {
          findings: [finding],
        }),
      );
    }
  }

  return {
    outcome: outcomes.some((each) => each.outcome === "held")
      ? "held"
      : outcomes.some((each) => each.outcome === "done")
        ? "done"
        : "nothing",
    summary: outcomes.map((each) => each.summary).join("; "),
    findings: outcomes.flatMap((each) => each.findings),
    outputs: outcomes.flatMap((each) => each.outputs),
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "heal",
  CurrentRun | Held | Log | RunLog | Runs | StepState
>({ id: "heal", check, act });
