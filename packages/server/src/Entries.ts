/**
 * What's left of the inbox's placing: how an update's entries were keyed,
 * which the older migrations still use to merge them, and where an entry
 * shows. Only what needs you is kept now, which nothing moves.
 */
import type { Domain } from "@upkeep/api";

/** A pull request's subject without its number, so the same update matches. */
export const withoutNumber = (subject: string) =>
  subject.replace(/\s*\(#\d+\)$/, "");

/**
 * An update's name without the versions or digests it moves to, such as
 * `Update Upkeep` from `Update Upkeep to 0.7.2 (#12)`, or `Update a, b` from
 * `Update a to 1.2, b to 1.2`, so every version of the same update shares one
 * entry.
 */
export const updateName = (subject: string) =>
  withoutNumber(subject).replace(
    /\s+(?:(?:digest|action|Docker tag)\s+)?to\s+v?[\w.+-]+(?=,|$)/gi,
    "",
  );

/** The entry every version of an update joins. */
export const updateKey = (subject: string) => `update:${updateName(subject)}`;

/**
 * Where an entry shows: where you moved it, else where its repositories'
 * rules put it when they all agree, else Upkeep's own call. Something that
 * needs a person is never moved.
 */
export const placed = (
  entry: {
    readonly kind: Domain.EntryKind;
    readonly routine: boolean;
    readonly repos: ReadonlyArray<string>;
  },
  moved: boolean | undefined,
  rules: ReadonlyMap<string, boolean>,
): Pick<Domain.Entry, "routine" | "placedBy"> => {
  if (entry.kind === "needs") {
    return { routine: entry.routine, placedBy: "upkeep" };
  }

  if (moved !== undefined) return { routine: moved, placedBy: "you" };

  const ruled = new Set(
    entry.repos.map((repo) => rules.get(repo.toLowerCase())),
  );

  const [rule] = ruled;

  return ruled.size === 1 && rule !== undefined
    ? { routine: rule, placedBy: "repository" }
    : { routine: entry.routine, placedBy: "upkeep" };
};
