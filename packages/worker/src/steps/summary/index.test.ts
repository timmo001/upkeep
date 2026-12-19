/**
 * The `daily-summary` step's act remembers the day only for a real run: a Try
 * it run (`hold`) leaves it alone, so the next real summary still points back
 * to the last one that was written.
 */
import {
  type Finding,
  StepCall,
  isBound,
  type StepInput,
} from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { Effect, Option, Predicate, Schema } from "effect";
import { StepState } from "../../runtime/StepState.ts";
import { execute } from "../releases/scripted.ts";
import { context, newFake } from "../releases/testing.ts";
import { act } from "./index.ts";

const input = (): StepInput<"daily-summary"> => {
  const call = StepCall.cases["daily-summary"].make({});

  if (!isBound(call) || !Predicate.isTagged(call, "daily-summary"))
    throw new Error("The summary step's input didn't bind");

  return call;
};

const Last = Schema.Struct({ day: Schema.String });

const findings: ReadonlyArray<Finding> = [
  {
    key: "summary:a",
    kind: "behaviour",
    summary: "Something changed",
    data: { section: "unasked", day: "2026-12-19" },
  },
];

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
  expect(kept.kept).toEqual(Option.some({ day: "2026-12-19" }));
});
