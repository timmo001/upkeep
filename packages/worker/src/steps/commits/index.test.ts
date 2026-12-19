/**
 * What the `commits-since` step keeps, over a real git mirror of a temporary
 * origin: a Try it run (`hold`) moves no cursor, neither when its check seeds
 * one nor when its act would move one, and a real run does.
 */
import { BunServices } from "@effect/platform-bun";
import { StepCall, isBound, type StepInput } from "@upkeep/api/steps";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Option, Predicate, Schema } from "effect";
import { layer as checkoutsLayer } from "../../checkouts/testing.ts";
import {
  outsidePush,
  removeRoot,
  seedOrigin,
  tempRoot,
  tipOn,
} from "../../checkouts/testing.ts";
import { StepState } from "../../runtime/StepState.ts";
import { execute } from "../releases/scripted.ts";
import { context, newFake } from "../releases/testing.ts";
import { act, check } from "./index.ts";

let root = "";

beforeEach(() => {
  root = tempRoot();
});

afterEach(() => removeRoot(root));

const Cursor = Schema.Struct({ sha: Schema.String });

test("a Try it run seeds and moves no cursor, and a real run does both", async () => {
  const repo = seedOrigin(root, "acme/site");

  const call = StepCall.cases["commits-since"].make({ repo });

  if (!isBound(call) || !Predicate.isTagged(call, "commits-since"))
    throw new Error("The commits step's input didn't bind");

  const input: StepInput<"commits-since"> = call;

  const key = "commits-since:acme/site";

  const kept = await execute(
    newFake(),
    "commits-since",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* check(input, context(true));

      const seededByTrial = yield* state.get(key, Cursor);

      yield* check(input, context(false));

      const seeded = yield* state.get(key, Cursor);

      yield* Effect.sync(() =>
        outsidePush(root, "acme/site", "main", "a.ts", "a\n"),
      );

      const found = yield* check(input, context(true));

      const trial = yield* act(found, input, context(true));
      const held = yield* state.get(key, Cursor);

      yield* act(found, input, context(false));

      return {
        seededByTrial,
        seeded,
        found,
        trial,
        held,
        moved: yield* state.get(key, Cursor),
      };
    }).pipe(
      Effect.provide(checkoutsLayer(root)),
      // The runtime's stand-in work-time command isn't a git
      Effect.provide(BunServices.layer),
    ),
  );

  const tip = tipOn(root, "acme/site", "main") ?? "";

  expect(Option.isNone(kept.seededByTrial)).toBeTrue();
  expect(Option.isSome(kept.seeded)).toBeTrue();
  expect(kept.found).toHaveLength(1);
  expect(kept.trial.outcome).toBe("held");
  expect(kept.held).toEqual(kept.seeded);
  expect(kept.moved).toEqual(Option.some({ sha: tip }));
});
