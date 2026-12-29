/**
 * The `daily-summary` step, all script: what was pushed since the last
 * summary, up to a week back, as one Inbox message with the code attached.
 * `check` finds one thing per push, or nothing, so nothing is sent. `act`
 * reads the commits, sends the message and remembers where it got to, only
 * once it's sent: a send that fails is tried again, and a run that gives up
 * leaves its pushes for the next.
 */
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { CoordinatorId, RunId } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Push } from "@upkeep/api/summary/Schema";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { DateTime, Duration, Effect, Option, Schema } from "effect";
import type { GitHubAccess } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import type { CurrentRun } from "../../runtime/Steps.ts";
import { readChanges } from "./read.ts";
import { kindOf, render } from "./report.ts";

const Last = Schema.Struct({
  since: Schema.optionalKey(Schema.DateTimeUtcFromString),
  until: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** The run that sent it, so a later attempt of that run covers the same again. */
  run: Schema.optionalKey(RunId),
});

const lastKey = "last";

/** What a run covers, kept from its first check, so a later try of it sends the same. */
const Window = Schema.Struct({
  since: Schema.DateTimeUtcFromString,
  until: Schema.DateTimeUtcFromString,
  day: Schema.String,
  run: RunId,
});

const windowKey = "window";

const longest = Duration.days(7);

const Found = Schema.Struct({
  push: Push,
  since: Schema.DateTimeUtcFromString,
  until: Schema.DateTimeUtcFromString,
  day: Schema.String,
  publicUrl: Schema.String,
});

const encodeFound = Schema.encodeSync(Found);
const decodeFound = Schema.decodeUnknownOption(Found);

export const check = Effect.fn("daily-summary.check")(function* (
  _input: StepInput<"daily-summary">,
  context: StepContext,
) {
  const summary = yield* Summary;
  const runLog = yield* RunLog;
  const state = yield* StepState;

  const now = yield* DateTime.now;
  const last = Option.getOrUndefined(yield* state.get(lastKey, Last));
  const kept = Option.getOrUndefined(yield* state.get(windowKey, Window));
  const again = kept?.run === context.run ? kept : undefined;

  const since =
    again?.since ??
    DateTime.max(
      last?.until ?? DateTime.subtract(now, { days: 1 }),
      DateTime.subtractDuration(now, longest),
    );

  const found = yield* summary.since({ since });
  const until = again?.until ?? found.until;
  const day = again?.day ?? found.day;

  if (again === undefined && !context.hold)
    yield* state.set(windowKey, Window, {
      since,
      until,
      day,
      run: context.run,
    });

  // A later push is the next summary's, which starts where this one ends
  const pushes = found.pushes.filter(
    (push) => DateTime.toEpochMillis(push.at) <= DateTime.toEpochMillis(until),
  );

  if (pushes.length === 0) {
    yield* runLog.info("Nothing was pushed since the last summary");

    return [];
  }

  return pushes.map((push): Finding => ({
    key: `${push.repo}@${push.commit}`,
    kind: kindOf(push),
    summary: push.line ?? `${push.repo}@${push.commit.slice(0, 7)}`,
    data: encodeFound({
      push,
      since,
      until,
      day,
      publicUrl: found.publicUrl,
    }),
  }));
});

export const act = Effect.fn("daily-summary.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"daily-summary">,
  context: StepContext,
) {
  const inbox = yield* Inbox;
  const state = yield* StepState;

  const found = findings.flatMap((finding) =>
    Option.toArray(decodeFound(finding.data)),
  );

  const [first] = found;

  if (first === undefined)
    return yield* new StepFailed({
      step: "daily-summary",
      message: "The summary check left no pushes",
      transient: false,
    });

  const changes = yield* readChanges(found.map((each) => each.push));

  if (changes.length === 0) {
    if (!context.hold)
      yield* state.set(lastKey, Last, {
        since: first.since,
        until: first.until,
        run: context.run,
      });

    return {
      outcome: "nothing",
      summary: "Nothing was pushed unasked since the last summary",
      findings,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;
  }

  const made = render({
    day: first.day,
    publicUrl: first.publicUrl,
    changes,
  });

  // A trial holds it: the report is shown, and nothing is sent or remembered
  if (!context.hold) {
    const name = `daily-summary-${first.day}.html`;

    yield* inbox
      .send({
        subject: made.title,
        body: `${made.message}\n\n[The code behind each line](${name})`,
        coordinator: CoordinatorId.make("general"),
        agentName: "Upkeep",
        key: `daily-summary:${context.run}`,
        page: { name, title: made.title, markdown: made.page },
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new StepFailed({
              step: "daily-summary",
              message: `The summary didn't reach the Inbox: ${error._tag}`,
              transient: true,
            }),
        ),
      );

    yield* state.set(lastKey, Last, {
      since: first.since,
      until: first.until,
      run: context.run,
    });
  }

  return {
    outcome: "done",
    summary: `${findings.length} ${findings.length === 1 ? "push" : "pushes"} in the summary for ${first.day}`,
    findings,
    outputs: [
      Output.cases.Report.make({
        id: `daily-summary:${first.day}`,
        title: made.title,
        markdown: made.message,
      }),
    ],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "daily-summary",
  | CurrentRun
  | GitHubAccess
  | GitHubRecords
  | Inbox
  | RunLog
  | StepState
  | Summary
>({ id: "daily-summary", check, act });
