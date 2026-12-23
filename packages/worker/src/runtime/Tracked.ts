/**
 * The repositories Upkeep follows. A sweep over all of them fails while the
 * list is empty, so doing nothing is seen rather than passing quietly. A step
 * that only sorts what it finds by the list, or has other work besides,
 * carries on without one.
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
    /** Every repository Upkeep follows, for a sweep: sorted and without repeats; fails when there are none. */
    readonly repos: () => Effect.Effect<ReadonlyArray<RepoSlug>, StepFailed>;
    /** The same list, empty when there are none. */
    readonly known: () => Effect.Effect<ReadonlyArray<RepoSlug>>;
    /** Those of them in a coordinator's remit (its own repositories, and those its owner globs match); none for a coordinator that doesn't exist. */
    readonly of: (
      coordinator: CoordinatorId,
    ) => Effect.Effect<ReadonlyArray<RepoSlug>>;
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

    const known = Effect.fnUntraced(function* () {
      const settings = yield* infra.settings();

      return sortedUnique(settings.repos);
    });

    const repos = Effect.fnUntraced(function* () {
      const all = yield* known();

      if (all.length === 0)
        return yield* new StepFailed({
          step: "tracked",
          message: noTrackedRepositories,
          transient: false,
        });

      return all;
    });

    const of = Effect.fnUntraced(function* (id: CoordinatorId) {
      const all = yield* coordinators.list();
      const found = all.find((coordinator) => coordinator.id === id);

      if (found === undefined) return [];

      return inRemit(yield* known(), found.remit);
    });

    return Tracked.of({ repos, known, of });
  }),
);
