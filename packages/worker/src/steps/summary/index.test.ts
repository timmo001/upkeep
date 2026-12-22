/**
 * The `daily-summary` step over the real Log and Held: `check` gathers the
 * previous local day whole, as one summary's findings, and a scheduled run
 * leaves a day already summarised alone, though not one its own earlier
 * attempt gathered. `act` remembers the day only for a real run: a Try it run
 * (`hold`) leaves it alone, so the next real summary still points back to the
 * last one that was written.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId, type Json, RunId } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import {
  type Finding,
  StepCall,
  type StepContext,
  isBound,
  type StepInput,
} from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { Effect, Option, Predicate, Schema } from "effect";
import { TestClock } from "effect/testing";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { currentOf, execute } from "../releases/scripted.ts";
import { context, decodeRepo, newFake } from "../releases/testing.ts";
import { act, check } from "./index.ts";

const input = (): StepInput<"daily-summary"> => {
  const call = StepCall.cases["daily-summary"].make({});

  if (!isBound(call) || !Predicate.isTagged(call, "daily-summary"))
    throw new Error("The summary step's input didn't bind");

  return call;
};

const Last = Schema.Struct({ day: Schema.String, run: RunId });

const findings: ReadonlyArray<Finding> = [
  {
    key: "summary:a",
    kind: "behaviour",
    summary: "Something changed",
    data: { section: "unasked", day: "2026-12-19" },
  },
];

/** A time on the clock of whoever runs the test, as the step reads its days. */
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime();

const scheduled = Fired.cases.Schedule.make({
  cron: "0 7 * * *",
  due: Schema.decodeSync(Fired.cases.Schedule.fields.due)(
    "2026-12-22T07:00:00.000Z",
  ),
});

const byHand = Fired.cases.ByHand.make({ by: "cli" });

const checked = (fired: Fired, over: Partial<StepContext> = {}) =>
  check(input(), Object.assign(context(false), over)).pipe(
    Effect.provideService(
      CurrentRun,
      currentOf("daily-summary", { fired: fired }),
    ),
  );

const row = (text: string) =>
  Effect.flatMap(Log, (log) =>
    log.append({ kind: "work", text, notable: true, level: "info" }),
  );

test("a Try it run doesn't remember the day, and a real one does", async () => {
  const kept = await execute(
    newFake(),
    "daily-summary",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* act(findings, input(), context(true));

      const held = yield* state.get("last", Last);

      yield* act(findings, input(), context(false));

      return { held, kept: yield* state.get("last", Last) };
    }),
  );

  expect(Option.isNone(kept.held)).toBeTrue();
  expect(Option.getOrUndefined(kept.kept)?.day).toBe("2026-12-19");
});

test("a summary links back to the last one written, by its dashboard address", async () => {
  const found = await execute(
    newFake(),
    "daily-summary",
    Effect.gen(function* () {
      yield* act(findings, input(), context(false));
      yield* row("Something changed");
      yield* TestClock.setTime(at(22, 7));

      return yield* checked(scheduled, { run: RunId.make("run_2") });
    }),
    {},
    { now: at(21, 12) },
  );

  expect(found.length).toBeGreaterThan(0);

  for (const finding of found)
    expect(finding.data).toMatchObject({
      previous: "/?sheet=report&id=daily-summary%3A2026-12-19",
    });
});

test("a wiki row's data says which landed decision it was, and its earlier steps aren't listed again", async () => {
  const found = await execute(
    newFake(),
    "daily-summary",
    Effect.gen(function* () {
      const log = yield* Log;

      const wiki = (text: string, data: Json) =>
        log.append({
          kind: "wiki",
          text,
          notable: true,
          level: "info",
          data,
        });

      yield* wiki("Proposed", { proposal: "prop_a" });
      yield* wiki("Landed", {
        decision: {
          proposal: "prop_a",
          path: "repos/acme/widgets",
          heading: "Call",
          his: true,
          said: { quote: "Do that", where: "chat" },
          overturned: [],
        },
      });
      yield* TestClock.setTime(at(22, 7));

      return yield* checked(scheduled);
    }),
    {},
    { now: at(21, 12) },
  );

  // Setting the fake up writes a row of its own, beside the wiki's
  expect(found.map((finding) => finding.summary)).not.toContain("Proposed");
  expect(
    found.map((finding) => [finding.kind, finding.summary]),
  ).toContainEqual([
    "wiki-decision",
    "repos/acme/widgets: Call, a decision of yours",
  ]);
  expect(
    found.find((finding) => finding.kind === "wiki-decision")?.data,
  ).toMatchObject({ section: "asked", quote: "Do that", where: "chat" });
});

test("a morning run gathers the whole day before, as one summary, and a scheduled one only once", async () => {
  const found = await execute(
    newFake(),
    "daily-summary",
    Effect.gen(function* () {
      const held = yield* Held;

      yield* row("Just after midnight");
      yield* TestClock.setTime(at(21, 23, 59));
      yield* row("Just before midnight");

      const item = yield* held.hold({
        kind: "decision",
        coordinator: CoordinatorId.make("upkeep"),
        title: "Which colour?",
        summary: "Asked about a colour.",
        choices: [{ id: "blue", label: "Blue" }],
        about: { repo: decodeRepo("acme/widgets") },
      });

      yield* held.answer({ held: item.id, choice: "blue", from: "dashboard" });
      yield* TestClock.setTime(at(22, 0, 1));
      yield* row("The next day");
      yield* TestClock.setTime(at(22, 7));

      const morning = yield* checked(scheduled);

      yield* act(morning, input(), context(false));

      return {
        morning,
        again: yield* checked(scheduled, { run: RunId.make("run_2") }),
        retried: yield* checked(scheduled),
        byHand: yield* checked(byHand, { run: RunId.make("run_3") }),
      };
    }),
    {},
    { now: at(21, 0, 1) },
  );

  const summaries = found.morning.map((finding) => finding.summary);

  expect(summaries).toContain("Just after midnight");
  expect(summaries).toContain("Just before midnight");
  expect(summaries).toContain("Which colour?: blue");
  expect(summaries).not.toContain("The next day");
  expect(found.morning.filter((finding) => finding.repo !== undefined)).toEqual(
    [],
  );

  for (const finding of found.morning)
    expect(finding.data).toMatchObject({
      day: "2026-12-21",
      reportId: "daily-summary:2026-12-21",
    });

  expect(
    found.morning.find((finding) => finding.kind === "decision")?.data,
  ).toMatchObject({ repo: "acme/widgets" });
  expect(found.again).toEqual([]);
  expect(found.retried).toEqual(found.morning);
  expect(found.byHand).toEqual(found.morning);
});
