/**
 * The repositories Upkeep follows, for steps that sweep them: every tracked
 * repository from settings, or those inside one coordinator's remit (its own
 * repositories, and the tracked ones its owner globs match). An empty list
 * fails, so a sweep over nothing is seen rather than passing quietly.
 */
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { globMatches } from "@upkeep/api/coordinators/route";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { noTrackedRepositories } from "@upkeep/api/runs/heal";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { StepFailed } from "@upkeep/api/steps";
import { Context, Effect, Layer } from "effect";

export class Tracked extends Context.Service<
  Tracked,
  {
    /** Every repository Upkeep follows, sorted and without repeats; fails when there are none. */
    readonly repos: () => Effect.Effect<ReadonlyArray<RepoSlug>, StepFailed>;
    /** Those of them in a coordinator's remit; none for a coordinator that doesn't exist. */
    readonly of: (
      coordinator: CoordinatorId,
    ) => Effect.Effect<ReadonlyArray<RepoSlug>, StepFailed>;
  }
>()("@upkeep/worker/runtime/Tracked/Tracked") {}

/** Sorted, each once. */
export const sortedUnique = <A extends string>(values: ReadonlyArray<A>) =>
  [...new Set(values)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The tracked repositories a remit's repositories and owner globs take in. */
export const inRemit = (
  tracked: ReadonlyArray<RepoSlug>,
  remit: {
    readonly repos: ReadonlyArray<RepoSlug>;
    readonly ownerGlobs: ReadonlyArray<string>;
  },
) =>
  tracked.filter(
    (repo) =>
      remit.repos.includes(repo) ||
      remit.ownerGlobs.some((glob) => globMatches(glob, repo)),
  );

export const layer = Layer.effect(
  Tracked,
  Effect.gen(function* () {
    const infra = yield* Infra;
    const coordinators = yield* Coordinators;

    const repos = Effect.fnUntraced(function* () {
      const settings = yield* infra.settings();

      if (settings.repos.length === 0)
        return yield* new StepFailed({
          step: "tracked",
          message: noTrackedRepositories,
          transient: false,
        });

      return sortedUnique(settings.repos);
    });

    const of = Effect.fnUntraced(function* (id: CoordinatorId) {
      const all = yield* coordinators.list();
      const found = all.find((coordinator) => coordinator.id === id);

      if (found === undefined) return [];

      return inRemit(yield* repos(), found.remit);
    });

    return Tracked.of({ repos, of });
  }),
);
