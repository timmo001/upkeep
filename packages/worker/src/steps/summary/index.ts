/**
 * The `daily-summary` step: the script half of the Daily summary, which
 * gathers what the day was; the agent step after it writes the report, with
 * the id `daily-summary:<day>`. `check` finds nothing when the summary is off
 * or the day had nothing important (`important.ts`), so no agent starts;
 * otherwise one finding per thing that happened, what happened unasked first.
 * `act` hands them on and remembers the day, so tomorrow's can point back.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { DateTime, Effect, Option, Schema } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { type Answered, gather, type Row } from "./important.ts";

const Last = Schema.Struct({ day: Schema.String });

const isRepo = Schema.is(RepoSlug);

const lastKey = "last";

/** What a run's log row says about how it ended: the outputs of each step. */
const RunData = Schema.Struct({
  steps: Schema.Array(Schema.Struct({ outputs: Schema.Array(Output) })),
});

const decodeRun = Schema.decodeUnknownOption(RunData);

const Change = Schema.Struct({ kind: Schema.String });

const decodeChange = Schema.decodeUnknownOption(Change);

const failed = (message: string) =>
  new StepFailed({ step: "daily-summary", message, transient: false });

const localDay = (at: DateTime.Utc) =>
  DateTime.formatIsoDate(DateTime.setZone(at, DateTime.zoneMakeLocal()));

export const check = Effect.fn("daily-summary.check")(function* (
  _input: StepInput<"daily-summary">,
  _context: StepContext,
) {
  const infra = yield* Infra;
  const log = yield* Log;
  const held = yield* Held;
  const runLog = yield* RunLog;
  const state = yield* StepState;

  const settings = yield* infra.settings();

  if (!settings.dailySummary.enabled) {
    yield* runLog.info("The daily summary is off");

    return [];
  }

  const today = localDay(yield* DateTime.now);
  const feed = yield* log.day({ day: today });

  const answered = (yield* held.list({ states: ["answered"] })).flatMap(
    (item): ReadonlyArray<Answered> =>
      item.answer !== undefined && localDay(item.answer.at) === today
        ? [
            {
              id: item.id,
              title: item.title,
              choice: item.answer.choice,
              repo: item.about.repo,
            },
          ]
        : [],
  );

  const notable = feed.notable.map((entry): Row => ({
    id: entry.id,
    kind: entry.kind,
    text: entry.text,
    level: entry.level,
    automation: entry.automation,
    change: Option.getOrUndefined(
      Option.map(decodeChange(entry.data), (data) => data.kind),
    ),
    outputs: Option.match(decodeRun(entry.data), {
      onNone: () => [],
      onSome: (data) => data.steps.flatMap((step) => step.outputs),
    }),
  }));

  const items = gather({ day: today, notable, answered });

  if (items.length === 0) {
    yield* runLog.info(`${today}: nothing important, so no summary`);

    return [];
  }

  const last = Option.getOrUndefined(yield* state.get(lastKey, Last));

  const previous =
    last !== undefined && last.day !== today
      ? { previous: `daily-summary:${last.day}` }
      : {};

  return items.map((item): Finding => {
    const found: Finding = {
      key: item.key,
      kind: item.kind,
      summary: item.summary,
      data: { section: item.section, day: today, ...item.data, ...previous },
    };

    return item.repo !== undefined && isRepo(item.repo)
      ? Object.assign(found, { repo: item.repo })
      : found;
  });
});

export const act = Effect.fn("daily-summary.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"daily-summary">,
  _context: StepContext,
) {
  const state = yield* StepState;

  const day = findings
    .flatMap((finding) => {
      const data = Schema.decodeUnknownOption(
        Schema.Struct({ day: Schema.String }),
      )(finding.data);

      return Option.isSome(data) ? [data.value.day] : [];
    })
    .at(0);

  if (day === undefined) return yield* failed("The summary check left no day");

  yield* state.set(lastKey, Last, { day });

  const count = (kind: string) =>
    findings.filter((finding) => finding.kind === kind).length;

  return {
    outcome: "done",
    summary: `${findings.length} things for ${day}: ${count("behaviour")} behaviour, ${count("fix")} fixes, ${count("patch")} updates, ${count("decision")} decisions`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "daily-summary",
  CurrentRun | Held | Infra | Log | RunLog | StepState
>({ id: "daily-summary", check, act });
