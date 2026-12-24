/**
 * The `decision-check` step: gathers his decisions over the last day or week
 * for a recap. `check` finds the held decisions he answered in the range, the
 * wiki pages updated in it that carry decisions of his, and the notable talk
 * and work in the Log; with nothing gathered, or the check turned off in
 * Settings and not asked for by hand, it finds nothing. `act` hands the
 * findings on: the definition's next `agent` step writes the recap and checks
 * each against the code and the wiki for a regression, a change, or a
 * decision answered in Held but never written down.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  defineStep,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Clock, DateTime, Effect, Predicate } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { lastWeek, repeatFinding } from "../repeats.ts";
import { daysOf, gather, rangeOf, within } from "./range.ts";

export const check = Effect.fn("decision-check.check")(function* (
  input: StepInput<"decision-check">,
  _context: StepContext,
) {
  const infra = yield* Infra;
  const held = yield* Held;
  const wiki = yield* Wiki;
  const log = yield* Log;
  const runLog = yield* RunLog;
  const current = yield* CurrentRun;

  const byHand =
    Predicate.isTagged(current.fired, "ByHand") ||
    Predicate.isTagged(current.fired, "TryIt");

  if (!(yield* infra.settings()).decisionCheck.enabled && !byHand) {
    yield* runLog.info("The decision check is off in Settings");

    return [];
  }

  const range = rangeOf(yield* Clock.currentTimeMillis, input.range);

  const answered = yield* held.list({
    kinds: ["decision"],
    states: ["answered"],
    area: "all",
  });

  const updated = (yield* wiki.index()).filter((entry) =>
    within(DateTime.toEpochMillis(entry.updatedAt), range),
  );

  const pages = yield* Effect.forEach(updated, (entry) =>
    wiki.page({ path: entry.path }).pipe(
      Effect.map((page) => [
        {
          path: entry.path,
          updatedAt: DateTime.toEpochMillis(entry.updatedAt),
          decisions: page.decisions,
        },
      ]),
      Effect.catchTag("PageNotFound", () => Effect.succeed([])),
    ),
  );

  const feeds = yield* Effect.forEach(daysOf(range), (day) => log.day({ day }));

  const gathered = gather({
    range,
    held: answered.map((item) => ({
      id: item.id,
      title: item.title,
      kind: item.kind,
      state: item.state,
      choices: item.choices,
      ...(item.answer !== undefined && {
        answer: {
          choice: item.answer.choice,
          text: item.answer.text,
          at: DateTime.toEpochMillis(item.answer.at),
          decidedBy: item.answer.decidedBy,
        },
      }),
    })),
    pages: pages.flat(),
    log: feeds.flatMap((feed) =>
      feed.notable.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        notable: entry.notable,
        text: entry.text,
        at: DateTime.toEpochMillis(entry.at),
      })),
    ),
  });

  if (gathered.length === 0)
    yield* runLog.info(`No decisions in the last ${input.range}`);

  const repeats = yield* lastWeek;

  return [
    ...gathered.map((each): Finding => ({
      key: `decision-check:${each.id}`,
      kind: each.source,
      summary: each.text,
      data: {
        source: each.source,
        text: each.text,
        at: DateTime.formatIso(DateTime.makeUnsafe(each.at)),
        ...(each.path !== undefined && { path: each.path }),
        ...(each.held !== undefined && { held: each.held }),
      },
    })),
    ...repeats.map((each) => repeatFinding(each, {})),
  ];
});

export const act = (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"decision-check">,
  _context: StepContext,
) =>
  Effect.succeed({
    outcome: "done",
    summary: `Gathered ${findings.filter((each) => each.kind !== "repeat").length} decisions and ${findings.filter((each) => each.kind === "repeat").length} repeats from the last ${input.range}`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome);

export const step = defineStep<
  "decision-check",
  Infra | Held | Wiki | Log | RunLog | CurrentRun
>({ id: "decision-check", check, act });
