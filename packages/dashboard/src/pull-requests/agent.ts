/**
 * What "Start agent" asks the server to start: a builder owned by the
 * coordinator the item's repository routes to, as `coordinators.route` says,
 * so the session has an owner from the start and never lands in Decisions as
 * an unowned one. A repository nothing routes, or a route that can't be
 * asked, goes to General.
 */
import type * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import type { PullRequestItem } from "@upkeep/api/pull-requests";
import type * as Sessions from "@upkeep/api/sessions/Service";
import type { StartSpec } from "@upkeep/api/sessions/Schema";
import { Effect } from "effect";
import { refOf } from "./model.ts";

const general = CoordinatorId.make("general");

/** The parts of the two services starting an agent needs. */
export interface Deps {
  readonly route: Coordinators.Interface["route"];
  readonly start: Sessions.Interface["start"];
}

export interface Started {
  readonly title: string;
  readonly prompt: string;
  /** The checkout the agent starts in, when the repository has one here. */
  readonly directory?: string;
}

export const specOf = (
  item: Pick<PullRequestItem, "repo" | "number" | "title">,
  started: Started,
  coordinator: CoordinatorId,
): StartSpec => ({
  title: started.title,
  role: "builder",
  why: `Started from the Pull requests sheet on ${refOf(item)}: ${item.title}`,
  prompt: started.prompt,
  coordinator,
  ...(started.directory !== undefined && { directory: started.directory }),
});

export const startAgent = (
  deps: Deps,
  item: Pick<PullRequestItem, "repo" | "number" | "title">,
  started: Started,
) =>
  deps.route({ repo: item.repo }).pipe(
    Effect.map((routed) => routed.coordinator),
    Effect.catchCause(() => Effect.succeed(general)),
    Effect.flatMap((coordinator) =>
      deps.start(specOf(item, started, coordinator)),
    ),
  );
