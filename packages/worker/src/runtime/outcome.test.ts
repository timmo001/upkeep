/**
 * The result of a run's steps as properties: being stopped wins (cancelled or
 * interrupted, as it was), then a failed step, then a held one, then a done
 * one, and nothing otherwise; the agent flag is set exactly when some step
 * started one; a summary never runs past 1,000 characters.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { agentOf, resultOf, summaryOf } from "./outcome.ts";

const outcomes = ["nothing", "done", "held", "failed"] as const;

const steps = gen.array(
  gen.record({
    outcome: gen.constantFrom(...outcomes),
    agent: gen.bool(),
  }),
  { maxLength: 8 },
);

propTest(
  "resultOf follows the precedence, and an empty list is nothing",
  property(
    steps,
    gen.constantFrom(undefined, "cancelled" as const, "interrupted" as const),
    (list, stopped, cx) => {
      const kinds = new Set(list.map((step) => step.outcome));
      const result = resultOf(list, stopped);

      cx.collect(result);

      const expected =
        stopped !== undefined
          ? stopped
          : kinds.has("failed")
            ? "failed"
            : kinds.has("held")
              ? "held"
              : kinds.has("done")
                ? "done"
                : "nothing";

      expect(result).toBe(expected);
    },
  ),
);

propTest(
  "agentOf is true exactly when some step started an agent",
  property(steps, (list) => {
    expect(agentOf(list)).toBe(list.some((step) => step.agent));
  }),
);

propTest(
  "a summary joins each step's line and never runs past 1,000 characters",
  property(
    gen.array(
      gen.record({
        id: gen.constantFrom("ci", "deps", "noop"),
        summary: gen.string({ maxLength: 400 }),
      }),
      { maxLength: 5 },
    ),
    (list, cx) => {
      const text = summaryOf(
        list.map(({ id, summary }) => ({ id, outcome: { summary } })),
      );

      const whole = list
        .map((step) => `${step.id}: ${step.summary}`)
        .join("; ");

      cx.collect(whole.length > 1_000 ? "cut" : "whole");

      expect(text.length).toBeLessThanOrEqual(1_000);

      if (whole.length <= 1_000) expect(text).toBe(whole);
      else {
        expect(text.endsWith("…")).toBe(true);
        expect(whole.startsWith(text.slice(0, -1))).toBe(true);
      }
    },
  ),
);
