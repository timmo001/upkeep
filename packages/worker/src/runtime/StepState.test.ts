/**
 * A step's cursors as properties over Automations' step state: what a step
 * sets, it gets back; two automations or two steps never share a key; and a
 * value that no longer decodes reads as absent. Automations is the server's
 * real `layerSql` over `:memory:`, with two definitions in its wiki folder.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Service as Automations } from "@upkeep/api/automations/Service";
import {
  definitionText,
  layer as automationsLayer,
  put,
} from "@upkeep/server/automations/testing";
import { expect } from "bun:test";
import { Effect, Layer, Option, Schema } from "effect";
import { claimedRun, makeCurrent } from "./fixtures.ts";
import { layer as runLogLayer } from "./RunLog.ts";
import { layer as stepStateLayer, StepState } from "./StepState.ts";
import { CurrentRun } from "./Steps.ts";

const Cursor = Schema.Struct({ sha: Schema.String, page: Schema.Int });

const Other = Schema.Struct({ label: Schema.String });

const layer = stepStateLayer.pipe(
  Layer.provideMerge(runLogLayer),
  Layer.provideMerge(automationsLayer),
);

const defined = Effect.gen(function* () {
  yield* put("ci-watch", definitionText({ id: "ci-watch" }));
  yield* put("deps-sweep", definitionText({ id: "deps-sweep" }));

  yield* Effect.flatMap(Automations, (automations) => automations.reload());
});

const as = (automation: string, step: "ci" | "deps" | "labels") =>
  Effect.provideService(
    CurrentRun,
    makeCurrent(claimedRun({ id: "run_1", automation, leaseUntil: 0 }), step),
  );

const run = <A>(effect: Effect.Effect<A, never, StepState>) =>
  Effect.runPromise(Effect.provide(Effect.andThen(defined, effect), layer));

const automations = gen.constantFrom("ci-watch", "deps-sweep");
const steps = gen.constantFrom("ci", "deps", "labels");
const keys = gen.constantFrom("a/b", "a/c", "x");

const cursor = gen.record({
  sha: gen.string({ maxLength: 10 }),
  page: gen.int({ min: 0, max: 99 }),
});

propTest(
  "what a step sets it gets back, and nothing else's",
  { maxRuns: 30, timeout: 20_000 },
  property(
    automations,
    steps,
    keys,
    cursor,
    automations,
    steps,
    async (automation, step, key, value, otherAutomation, otherStep, cx) => {
      const sameScope = automation === otherAutomation && step === otherStep;

      cx.collect(sameScope ? "same scope" : "other scope");

      await run(
        Effect.gen(function* () {
          const state = yield* StepState;

          yield* as(automation, step)(state.set(key, Cursor, value));

          const back = yield* as(automation, step)(state.get(key, Cursor));

          expect(back).toEqual(Option.some(value));

          const beside = yield* as(
            otherAutomation,
            otherStep,
          )(state.get(key, Cursor));

          expect(Option.isSome(beside)).toBe(sameScope);
        }),
      );
    },
  ),
);

propTest(
  "a removed key and an unwritten one are both absent, and the rest stay",
  { maxRuns: 30, timeout: 20_000 },
  property(keys, keys, cursor, async (written, removed, value) => {
    await run(
      Effect.gen(function* () {
        const state = yield* StepState;
        const here = as("ci-watch", "ci");

        yield* here(state.set(written, Cursor, value));
        yield* here(state.remove(removed));

        const back = yield* here(state.get(written, Cursor));

        expect(Option.isSome(back)).toBe(written !== removed);
      }),
    );
  }),
);

propTest(
  "a value that no longer decodes reads as absent, and lists without it",
  { maxRuns: 30, timeout: 20_000 },
  property(
    keys,
    gen.string({ maxLength: 8 }),
    cursor,
    async (key, label, value) => {
      await run(
        Effect.gen(function* () {
          const state = yield* StepState;
          const here = as("ci-watch", "ci");

          yield* here(state.set(key, Other, { label }));

          expect(yield* here(state.get(key, Cursor))).toEqual(Option.none());

          yield* here(state.set(`${key}/fine`, Cursor, value));

          const listed = yield* here(state.list(key, Cursor));

          expect(
            listed.map((entry) => ({ key: entry.key, value: entry.value })),
          ).toEqual([{ key: `${key}/fine`, value }]);
        }),
      );
    },
  ),
);
