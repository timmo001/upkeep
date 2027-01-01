/**
 * Every followed repository's, every one `dot` knows and every coordinator's
 * mark, as it is now: the settings, the coordinators and the logos in their
 * checkouts. An icon that's only suggested is worked out here and never saved.
 */
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Infra from "@upkeep/api/infra/Service";
import type { Logo, MarkList } from "@upkeep/api/marks";
import { Context, Effect, Layer, Semaphore } from "effect";
import { Repositories } from "../repositories/Repositories.ts";
import * as Icons from "./icons.ts";
import * as Logos from "./logos.ts";
import { markSet, marksOf, namesake } from "./resolve.ts";

export class Marks extends Context.Service<
  Marks,
  { readonly list: Effect.Effect<MarkList> }
>()("@upkeep/server/marks/Marks") {}

export const layer = Layer.effect(
  Marks,
  Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const coordinatorRecords = yield* Coordinators.Service;
    const repositories = yield* Repositories;
    const logoIn = yield* Logos.make;
    const one = Semaphore.makeUnsafe(1);

    const list = one.withPermits(1)(
      Effect.gen(function* () {
        const { marks, repos } = yield* infra.settings();
        const coordinators = yield* coordinatorRecords.list();
        const listed = yield* repositories.list;

        // A shortcut into a repository has its slug too, so the shortest path is the checkout
        const checkouts = new Map<string, string>();

        const slugs = new Map<string, string>(
          repos.map((slug) => [slug.toLowerCase(), slug]),
        );

        for (const { slug, path } of listed.toSorted(
          (a, b) => b.path.length - a.path.length,
        )) {
          if (slug === null) continue;

          checkouts.set(slug.toLowerCase(), path);
        }

        for (const { slug } of listed) {
          if (slug !== null && !slugs.has(slug.toLowerCase()))
            slugs.set(slug.toLowerCase(), slug);
        }

        const logoOf = (slug: string, named: string | undefined) => {
          const checkout = checkouts.get(slug.toLowerCase());

          return checkout === undefined
            ? Effect.succeed(undefined)
            : logoIn(checkout, named);
        };

        const logos = new Map<string, Logo>();

        for (const slug of slugs.values()) {
          const logo = yield* logoOf(slug, markSet(marks, slug)?.logo);

          if (logo !== undefined) logos.set(slug, logo);
        }

        for (const coordinator of coordinators) {
          const own = namesake(coordinator, [...slugs.values()], coordinators);

          if (own === undefined) continue;

          const named = markSet(marks, coordinator.id)?.logo;

          const logo =
            named === undefined ? logos.get(own) : yield* logoOf(own, named);

          if (logo !== undefined) logos.set(coordinator.id, logo);
        }

        return marksOf(
          {
            marks,
            repositories: [...slugs.values()],
            coordinators,
            logos,
          },
          Icons,
        );
      }),
    );

    return Marks.of({ list });
  }),
);
