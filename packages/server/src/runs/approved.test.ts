/**
 * An approved pull request is answered and then queued, and a restart can fall
 * between the two.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the tests spell triggers and steps as plain data */
import { expect, test } from "bun:test";
import type { PullCard } from "@upkeep/api/held/Schema";
import { seenOf } from "@upkeep/api/held/pull";
import * as Held from "@upkeep/api/held/Service";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { Service } from "@upkeep/api/runs/Service";
import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { definitionOf } from "./fixtures.ts";
import { layerSql } from "./Sql.ts";
import { baseLayer, Fixture } from "./testing.ts";

const repo = RepoSlug.make("timmo001/upkeep");

const card: PullCard = {
  repo,
  headRepo: repo,
  branch: "feature",
  base: "main",
  title: "A change",
  body: "",
  draft: false,
  boxes: [],
  shepherd: false,
  hidden: { comments: [], template: false, invisible: [], mentions: [] },
};

test("an approval answered just before a restart is queued when Runs starts again, once", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "review-settle",
          triggers: [{ _tag: "Upkeep", event: "review.answered" }],
          steps: [{ _tag: "review-settle" }],
        }),
      );

      // Answered while no Runs is up to hear it
      const item = yield* held.hold({
        kind: "review",
        coordinator: CoordinatorId.make("upkeep"),
        title: "Open a pull request",
        summary: "A change.",
        choices: [{ id: "approve", label: "Approve" }],
        about: { repo },
        detail: {
          repo,
          branch: card.branch,
          base: card.base,
          commits: [],
          patch: "",
          handler: "pull",
          pull: card,
        },
      });

      yield* held.answer({
        held: item.id,
        from: "dashboard",
        choice: "approve",
        seen: seenOf(card),
        ticked: [],
      });

      yield* TestClock.adjust("1 minute");

      const queued = Effect.scoped(
        Effect.gen(function* () {
          const runs = Context.get(yield* Layer.build(layerSql), Service);

          yield* TestClock.adjust("1 minute");

          return (yield* runs.list({})).map((each) => each.automation);
        }),
      );

      return { first: yield* queued, again: yield* queued };
    }).pipe(Effect.provide(baseLayer()), Effect.scoped),
  );

  expect(result.first.map(String)).toEqual(["review-settle"]);
  expect(result.again.map(String)).toEqual(["review-settle"]);
});
