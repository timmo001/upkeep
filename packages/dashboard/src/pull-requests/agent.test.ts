/**
 * "Start agent" starts its session owned by the coordinator the repository
 * routes to, falling back to General when that can't be asked, and says in its
 * `why` which item it was started on.
 */
import { describe, expect, test } from "bun:test";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { StartSpec } from "@upkeep/api/sessions/Schema";
import { Effect } from "effect";
import { startAgent, type Deps } from "./agent.ts";

const item = {
  repo: RepoSlug.make("acme/thing"),
  number: 12,
  title: "Fix the thing",
};

const run = (route: Deps["route"], directory?: string) => {
  const starts: Array<StartSpec> = [];
  const asked: Array<unknown> = [];

  const deps: Deps = {
    route: (subject) => {
      asked.push(subject);

      return route(subject);
    },
    start: (spec) => {
      starts.push(spec);

      return Effect.die("the session itself isn't read");
    },
  };

  return Effect.runPromiseExit(
    startAgent(deps, item, {
      title: item.title,
      prompt: "Look at it",
      ...(directory !== undefined && { directory }),
    }),
  ).then(() => ({ starts, asked }));
};

describe("Start agent's owner", () => {
  test("is the coordinator the repository routes to, asked by its repository", async () => {
    const { starts, asked } = await run(() =>
      Effect.succeed({ coordinator: CoordinatorId.make("upkeep"), by: "repo" }),
    );

    expect(asked).toEqual([{ repo: "acme/thing" }]);
    expect(starts.map((spec) => spec.coordinator)).toEqual([
      CoordinatorId.make("upkeep"),
    ]);
    expect(starts[0]?.role).toEqual("builder");
  });

  test("is general when nothing routes the repository", async () => {
    const { starts } = await run(() =>
      Effect.succeed({
        coordinator: CoordinatorId.make("general"),
        by: "general",
      }),
    );

    expect(starts.map((spec) => spec.coordinator)).toEqual([
      CoordinatorId.make("general"),
    ]);
  });

  test("is general when the route can't be asked", async () => {
    const { starts } = await run(() => Effect.die("route is down"));

    expect(starts.map((spec) => spec.coordinator)).toEqual([
      CoordinatorId.make("general"),
    ]);
  });

  test("names the item in its why, and keeps the checkout it starts in", async () => {
    const { starts } = await run(
      () =>
        Effect.succeed({
          coordinator: CoordinatorId.make("upkeep"),
          by: "repo",
        }),
      "/home/me/repos/thing",
    );

    expect(starts[0]?.why).toEqual(
      "Started from the Pull requests sheet on acme/thing#12: Fix the thing",
    );
    expect(starts[0]?.directory).toEqual("/home/me/repos/thing");
  });
});
