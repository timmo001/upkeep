/**
 * Properties of the model check before an agent starts: a listing that
 * misses the model, as OpenCode's does while it reloads its providers, is
 * tried again 10 seconds later, up to six more times, while a listing that
 * fails is given up on at once.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { Clock, Effect, Exit, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { AgentFailed, modelListed } from "./agent";

class ListingFailed extends Schema.TaggedError<ListingFailed>()(
  "ListingFailed",
  { message: Schema.String },
) {}

const model = "anthropic/claude-sonnet";

const listings = {
  missing: "openai/gpt-5\nanthropic/claude-haiku\n",
  listed: `openai/gpt-5\n  ${model}  \n`,
} as const;

type Listing = "missing" | "listed" | "broken";

propTest(
  "a listing without the model is tried again up to six times, 10 seconds apart, and a failed one isn't",
  property(
    gen.int({ min: 0, max: 9 }),
    gen.constantFrom<Listing>("listed", "broken"),
    async (missed, then, cx) => {
      // OpenCode misses the model `missed` times, then lists it or fails
      const answer = (call: number): Listing =>
        call < missed ? "missing" : then;

      const calls = Math.min(missed, 6) + 1;
      const ended = missed > 6 ? "missing" : then;

      cx.collect(ended);

      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const at: Array<number> = [];

          const models = Effect.gen(function* () {
            const now = answer(at.length);

            at.push(yield* Clock.currentTimeMillis);

            return now === "broken"
              ? yield* new ListingFailed({ message: "opencode exited with 1" })
              : listings[now];
          });

          const fiber = yield* Effect.forkChild(
            Effect.exit(modelListed(models, model)),
          );

          yield* TestClock.adjust("2 minutes");

          return { exit: yield* Fiber.join(fiber), at };
        }).pipe(Effect.provide(TestClock.layer())),
      );

      expect(seen.at).toEqual(
        [...Array(calls).keys()].map((call) => call * 10_000),
      );

      const error = Option.getOrUndefined(Exit.findErrorOption(seen.exit));

      if (ended === "listed") expect(Exit.isSuccess(seen.exit)).toBe(true);
      else if (ended === "broken") expect(error).toBeInstanceOf(ListingFailed);
      else {
        expect(error).toBeInstanceOf(AgentFailed);
        expect(error?.message).toBe(`OpenCode has no model ${model}`);
      }
    },
  ),
);
