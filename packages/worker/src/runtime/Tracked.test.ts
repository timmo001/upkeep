/** What a step over the tracked repositories does while there are none. */
import { CoordinatorId } from "@upkeep/api/ids";
import { layer as runsLayer } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Host } from "../steps/deps/Host.ts";
import { targets } from "../steps/deps/shared.ts";
import {
  current,
  hostLayer,
  newRecording,
  repo,
} from "../steps/deps/testing.ts";
import { automationId } from "./fixtures.ts";
import { layer as trackedLayer, Tracked } from "./Tracked.ts";

const nowhere = HttpClient.make((request) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
  ),
);

/** `targets` for one repository, or a sweep, over the real empty list. */
const run = (named: typeof repo | undefined) => {
  const recording = newRecording();

  return Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* Host;
      const tracked = yield* Tracked;

      const found = yield* targets({
        step: "deps",
        repo: named,
        automation: automationId("deps"),
        fired: current(false).fired,
      }).pipe(
        Effect.provideService(
          Host,
          Host.of({ ...host, tracked: tracked.repos() }),
        ),
        Effect.map((each) => each.length),
        Effect.catch((error) => Effect.succeed(error.message)),
      );

      return { found, lines: recording.lines };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(trackedLayer, hostLayer(nowhere, recording)).pipe(
          Layer.provide(runsLayer()),
        ),
      ),
    ),
  );
};

test("a sweep over an empty list fails, saying where to add repositories", async () => {
  expect((await run(undefined)).found).toBe(
    "The list of repositories Upkeep follows is empty, so this sweep did nothing. Upkeep's coordinator is looking into it.",
  );
});

test("a step that only sorts by the list carries on while it's empty", async () => {
  expect(
    await Effect.runPromise(
      Effect.gen(function* () {
        const tracked = yield* Tracked;

        return [
          yield* tracked.known(),
          yield* tracked.of(CoordinatorId.make("upkeep")),
        ];
      }).pipe(Effect.provide(trackedLayer.pipe(Layer.provide(runsLayer())))),
    ),
  ).toEqual([[], []]);
});

test("one named repository over an empty list is only skipped", async () => {
  expect(await run(repo)).toEqual({
    found: 0,
    lines: [`info ${repo}: skipped, not tracked`],
  });
});
