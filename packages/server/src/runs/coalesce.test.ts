/**
 * Replays of generated bursts through the real Runs layer: many failing
 * `workflow_run` events on one head SHA queue one `ci` run per commit, and a
 * storm of releases of one package makes one deferred `bump` run per
 * consumer carrying the newest release, however the firings overlap.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the tests spell firings, steps and decisions as plain data and read replies by tag */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AutomationId } from "@upkeep/api/ids";
import { Fired } from "@upkeep/api/runs/Schema";
import { Service } from "@upkeep/api/runs/Service";
import { Effect } from "effect";
import { definitionOf, github, shaOf } from "./fixtures.ts";
import { Fixture, layer } from "./testing.ts";

const run = <A, E>(body: Effect.Effect<A, E, Service | Fixture>) =>
  Effect.runPromise(body.pipe(Effect.provide(layer())));

const ci = AutomationId.make("ci");
const bump = AutomationId.make("bump");

propTest(
  "many workflow_run failures on one head SHA queue one ci run per commit, whatever order they overlap in",
  { maxRuns: 30, timeout: 20_000 },
  property(
    gen.array(gen.int({ min: 0, max: 3 }), { minLength: 1, maxLength: 24 }),
    async (commits) => {
      const open = await run(
        Effect.gen(function* () {
          const runs = yield* Service;
          const fixture = yield* Fixture;

          yield* fixture.put(
            definitionOf({
              id: "ci",
              coalesce: "head-sha",
              steps: [{ _tag: "ci" }],
              triggers: [{ _tag: "GitHub", event: "workflow_run" }],
            }),
          );

          yield* Effect.forEach(
            commits,
            (commit, index) =>
              runs.queue({
                automation: ci,
                fired: github({
                  delivery: `delivery-${index}`,
                  event: "workflow_run",
                  sha: shaOf(commit),
                  workflow: "ci",
                }),
              }),
            { concurrency: 8 },
          );

          return yield* runs.list({ automation: ci });
        }),
      );

      const distinct = new Set(commits);

      expect(open).toHaveLength(distinct.size);

      expect(open.reduce((sum, one) => sum + one.merged + 1, 0)).toBe(
        commits.length,
      );

      for (const one of open) {
        expect(one.steps[0]).toMatchObject({
          _tag: "ci",
          sha: one.bindings.sha,
        });
      }
    },
  ),
);

propTest(
  "a release storm across many releases makes one deferred bump run per consumer",
  { maxRuns: 30, timeout: 20_000 },
  property(
    gen.int({ min: 2, max: 16 }),
    gen.int({ min: 1, max: 4 }),
    async (releases, consumers) => {
      const open = await run(
        Effect.gen(function* () {
          const runs = yield* Service;
          const fixture = yield* Fixture;

          yield* fixture.put(
            definitionOf({
              id: "bump",
              coalesce: "release-burst",
              when: "overnight",
              steps: [{ _tag: "bump" }],
              triggers: [{ _tag: "Upkeep", event: "release.found" }],
            }),
          );

          const firings = Array.from({ length: releases }, (_, release) =>
            Array.from({ length: consumers }, (_, consumer) =>
              Fired.cases.Upkeep.make({
                event: "release.found",
                repo: github({ repo: `timmo001/consumer-${consumer}` }).repo,
                package: "@upkeep/cli",
                version: `1.0.${release}`,
              }),
            ),
          ).flat();

          yield* Effect.forEach(
            firings,
            (fired) => runs.queue({ automation: bump, fired }),
            { concurrency: 6 },
          );

          return yield* runs.list({ automation: bump });
        }),
      );

      expect(open).toHaveLength(consumers);

      for (const one of open) {
        expect(one.state).toBe("deferred");
        expect(one.merged).toBe(releases - 1);
        expect(one.bindings.version).toBe(`1.0.${releases - 1}`);
        expect(one.steps[0]).toMatchObject({ version: `1.0.${releases - 1}` });
      }

      expect(new Set(open.map((one) => one.bindings.repo)).size).toBe(
        consumers,
      );
    },
  ),
);
