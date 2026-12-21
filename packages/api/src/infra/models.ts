/**
 * Which models a session may run on, decided without I/O: the repository's
 * list for the role when it has one, else the coordinator's, else the global
 * list. The answer is the whole list in order, and a session starts on the
 * first entry it can use; nothing here picks a model by judgement.
 */
import type { CoordinatorId, RepoSlug } from "../ids.ts";
import type { Profile, Role } from "../sessions/Schema.ts";
import type { Models, Profiles } from "./Schema.ts";

/** What a session belongs to, for choosing its list: the coordinator and the repositories its work or run is about. */
export interface ModelScope {
  readonly coordinator?: CoordinatorId | undefined;
  /** In order of preference: the first with a list for the role is the one. */
  readonly repos?: ReadonlyArray<RepoSlug> | undefined;
}

export const modelsFor = (
  profiles: Profiles,
  role: Role,
  scope: ModelScope,
): Models => {
  for (const repo of scope.repos ?? []) {
    const own = profiles.repos[repo]?.[role];

    if (own !== undefined) return own;
  }

  const coordinator =
    scope.coordinator === undefined
      ? undefined
      : profiles.coordinators[scope.coordinator]?.[role];

  return coordinator ?? profiles.roles[role];
};

/** Where a model sits in a list, or undefined when it isn't in it, such as after a switch by hand. */
export const positionOf = (
  models: ReadonlyArray<Profile>,
  profile: Profile,
): number | undefined => {
  const found = models.indexOf(profile);

  return found === -1 ? undefined : found;
};
