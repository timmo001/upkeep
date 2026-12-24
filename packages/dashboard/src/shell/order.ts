/**
 * The one order coordinators are listed in, wherever they're listed: General,
 * then the one Settings picks to answer Just ask and the speakers
 * (`homeCoordinator`), then the rest by name. The first two are pinned apart
 * from the rest where a list has room to say so.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";

/** The `homeCoordinator` setting: `null` when none is picked, or the server is slow to say on a first visit, `undefined` until then. */
export type Home = CoordinatorId | null | undefined;

interface Listed {
  readonly id: string;
  readonly name: string;
  readonly state?: Coordinator["state"] | undefined;
}

/** Where a coordinator goes: 0 for General, 1 for the home one unless it's retired, 2 for the rest. */
export const placeOf = (
  coordinator: Pick<Listed, "id" | "state">,
  home: Home,
): 0 | 1 | 2 => {
  if (coordinator.id === "general") return 0;

  return coordinator.id === home && coordinator.state !== "retired" ? 1 : 2;
};

export const inOrder = <A extends Listed>(
  coordinators: Iterable<A>,
  home: Home,
): Array<A> =>
  [...coordinators].toSorted(
    (a, b) =>
      placeOf(a, home) - placeOf(b, home) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
