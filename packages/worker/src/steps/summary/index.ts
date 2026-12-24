/**
 * The `daily-summary` step: the script half of the Daily summary, which
 * gathers what the previous local day was; the agent step after it writes the
 * report, with the id `daily-summary:<day>`. `check` finds nothing when the
 * summary is off, the day had nothing important (`important.ts`) or a
 * scheduled run's day is already summarised, so no agent starts; otherwise one
 * finding per thing that happened, what happened unasked first. A finding's
 * repository is in its data, not on it, so the agent step starts one agent for
 * the whole day. `act` hands them on and remembers the day, so the next can
 * link back to its report.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { RunId } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { reportLink } from "@upkeep/api/log/report";
import { Service as Log } from "@upkeep/api/log/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import {
  defineStep,
  type Finding,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { LandedDecision } from "@upkeep/api/wiki/Schema";
import { DateTime, Effect, Option, Schema, Struct } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { repeatFinding, weekTo } from "../repeats.ts";
import { type Answered, gather, outputsOf, type Row } from "./important.ts";

const Last = Schema.Struct({
  day: Schema.String,
  /** The run that gathered it, so a later attempt of that run gathers it again. */
  run: Schema.optionalKey(RunId),
});

const lastKey = "last";

const Change = Schema.Struct({ kind: Schema.String });

const decodeChange = Schema.decodeUnknownOption(Change);

const decodeDecision = Schema.decodeUnknownOption(
  Schema.Struct({ decision: LandedDecision }),
);

const decodeProposal = Schema.decodeUnknownOption(
  Schema.Struct({ proposal: Schema.String }),
);

const failed = (message: string) =>
  new StepFailed({ step: "daily-summary", message, transient: false });

const local = (at: DateTime.DateTime) =>
  DateTime.setZone(at, DateTime.zoneMakeLocal());

const localDay = (at: DateTime.DateTime) => DateTime.formatIsoDate(local(at));

export const check = Effect.fn("daily-summary.check")(function* (
  _input: StepInput<"daily-summary">,
  context: StepContext,
) {
  const infra = yield* Infra;
  const log = yield* Log;
  const held = yield* Held;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const current = yield* CurrentRun;

  const settings = yield* infra.settings();

  if (!settings.dailySummary.enabled) {
    yield* runLog.info("The daily summary is off");

    return [];
  }

  // The last instant before today's local midnight, so the day is the previous one, whole
  const end = DateTime.subtract(
    DateTime.startOf(local(yield* DateTime.now), "day"),
    { milliseconds: 1 },
  );

  const day = localDay(end);
  const last = Option.getOrUndefined(yield* state.get(lastKey, Last));

  if (
    Fired.guards.Schedule(current.fired) &&
    last?.day === day &&
    last.run !== context.run
  ) {
    yield* runLog.info(`${day} is already summarised`);

    return [];
  }

  const feed = yield* log.day({ day });

  const answered = (yield* held.list({ states: ["answered"] })).flatMap(
    (item): ReadonlyArray<Answered> =>
      item.answer !== undefined &&
      item.answer.decidedBy === undefined &&
      localDay(item.answer.at) === day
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
    decision: Option.getOrUndefined(
      Option.map(decodeDecision(entry.data), (data) => data.decision),
    ),
    proposal: Option.getOrUndefined(
      Option.map(decodeProposal(entry.data), (data) => data.proposal),
    ),
    outputs: outputsOf(entry.data),
  }));

  const items = gather({ day, notable, answered });

  if (items.length === 0) {
    yield* runLog.info(`${day}: nothing important, so no summary`);

    return [];
  }

  const shared = {
    day,
    reportId: `daily-summary:${day}`,
    ...(last !== undefined &&
      last.day !== day && {
        previous: reportLink("", `daily-summary:${last.day}`),
      }),
  };

  const repeats = (yield* weekTo(DateTime.toEpochMillis(end))).map(
    (each): Finding =>
      Struct.omit(
        repeatFinding(each, {
          ...shared,
          ...(each.repo !== undefined && { repo: each.repo }),
        }),
        ["repo"],
      ),
  );

  return [
    ...items.map((item): Finding => ({
      key: item.key,
      kind: item.kind,
      summary: item.summary,
      data: {
        section: item.section,
        ...item.data,
        ...shared,
        ...(item.repo !== undefined && { repo: item.repo }),
      },
    })),
    ...repeats,
  ];
});

export const act = Effect.fn("daily-summary.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"daily-summary">,
  context: StepContext,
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

  if (!context.hold) yield* state.set(lastKey, Last, { day, run: context.run });

  const count = (kind: string) =>
    findings.filter((finding) => finding.kind === kind).length;

  return {
    outcome: "done",
    summary: `${findings.length} things for ${day}: ${count("behaviour")} behaviour, ${count("fix")} fixes, ${count("patch")} updates, ${count("decision")} decisions, ${count("wiki-decision")} wiki decisions, ${count("repeat")} repeats`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "daily-summary",
  CurrentRun | Held | Infra | Log | RunLog | StepState
>({ id: "daily-summary", check, act });
