/**
 * The model check's decisions, as pure functions: which places use a model
 * that isn't served or is retired, or that a profile says otherwise about, which served
 * models are new in a role's family and when they're ready for a look
 * (two weeks after first sight), and when the monthly pass is due. A model
 * in a profile is written `provider/id#variant`; what OpenCode serves is
 * `provider/id`, so the variant is set aside to compare.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import type { Role } from "@upkeep/api/sessions/Schema";

/** Two weeks, the time a new model waits before a candidate is ready. */
export const readyAfter = 14 * 24 * 60 * 60 * 1000;

/** `provider/id` of a profile or model string, without its `#variant`. */
export const modelOf = (profile: string) => profile.split("#")[0] ?? profile;

const variantOf = (profile: string) => profile.split("#")[1];

/** One place that names a model: a config file's key, an agent file, or a profile. */
export interface Place {
  /** Where, in words a person can find: `owner/repo:path#key`. */
  readonly place: string;
  /** The repository the place is in, when it's in one. */
  readonly repo?: RepoSlug | undefined;
  /** As written, `provider/id` with an optional `#variant`. */
  readonly model: string;
  /** The role the place does the job of, when it says. */
  readonly role?: Role | undefined;
  /** A provider's catalogue entry rather than a model in use. */
  readonly catalogue?: boolean | undefined;
}

export type Profiles = Readonly<Record<Role, string>>;

export type Flag =
  | {
      readonly kind: "unserved";
      readonly place: string;
      readonly model: string;
    }
  | { readonly kind: "gone"; readonly place: string; readonly model: string }
  | {
      readonly kind: "retired";
      readonly place: string;
      readonly model: string;
    }
  | {
      readonly kind: "contradiction";
      readonly place: string;
      readonly model: string;
      readonly role: Role;
      readonly profile: string;
      readonly repo?: RepoSlug | undefined;
    }
  | {
      readonly kind: "split";
      readonly role: Role;
      readonly places: ReadonlyArray<string>;
      readonly models: ReadonlyArray<string>;
    };

/** Whether a place's model differs from what the role's profile says. */
export const contradicts = (model: string, profile: string) =>
  modelOf(model) !== modelOf(profile) ||
  (variantOf(model) !== undefined && variantOf(model) !== variantOf(profile));

/**
 * What the places raise: a model in use that isn't served or that OpenCode
 * marks retired, a catalogue entry for a model that's gone, a place whose
 * model differs from its role's profile, and two places doing one job on
 * different models. A served model that matches its profile raises nothing.
 */
export const placeFlags = (
  places: ReadonlyArray<Place>,
  served: ReadonlySet<string>,
  profiles: Profiles,
  retired: ReadonlySet<string> = new Set(),
): ReadonlyArray<Flag> => {
  const flags: Array<Flag> = [];
  const byRole = new Map<Role, Array<Place>>();

  for (const place of places) {
    if (!served.has(modelOf(place.model)))
      flags.push({
        kind: place.catalogue === true ? "gone" : "unserved",
        place: place.place,
        model: modelOf(place.model),
      });
    else if (place.catalogue !== true && retired.has(modelOf(place.model)))
      flags.push({
        kind: "retired",
        place: place.place,
        model: modelOf(place.model),
      });

    if (place.catalogue === true || place.role === undefined) continue;

    const profile = profiles[place.role];

    if (contradicts(place.model, profile))
      flags.push({
        kind: "contradiction",
        place: place.place,
        model: place.model,
        role: place.role,
        profile,
        repo: place.repo,
      });

    byRole.set(place.role, [...(byRole.get(place.role) ?? []), place]);
  }

  for (const [role, doing] of byRole) {
    const models = [...new Set(doing.map((place) => modelOf(place.model)))];

    if (models.length > 1)
      flags.push({
        kind: "split",
        role,
        places: doing.map((place) => place.place).toSorted(),
        models: models.toSorted(),
      });
  }

  return flags;
};

/** `provider/` and the id up to its first version number: `claude-opus-5.5` is in `claude-opus`. */
export const familyOf = (model: string) => {
  const id = modelOf(model);
  const slash = id.indexOf("/");

  // A digit in the provider's name (`302ai`) isn't a version
  return `${id.slice(0, slash + 1)}${id.slice(slash + 1).replace(/[-.]?\d.*$/, "")}`;
};

/** A served model seen before: when it was first seen, and whether it has been called ready. */
export interface Seen {
  readonly firstSeen: number;
  readonly ready?: boolean;
}

export type Known = Readonly<Record<string, Seen>>;

export interface Candidates {
  /** Models seen for the first time now. */
  readonly fresh: ReadonlyArray<string>;
  /** Models first seen at least two weeks ago, not called ready before. */
  readonly ready: ReadonlyArray<string>;
  /** What to remember: every served model in a role's family. */
  readonly next: Known;
}

/**
 * New served models in a role's family. With nothing known yet, what's
 * served is remembered as already known and nothing is new. A model in a
 * profile or in any of a role's lists is in use, not a candidate.
 */
export const candidates = (input: {
  readonly served: ReadonlySet<string>;
  readonly profiles: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly known: Known | undefined;
  readonly now: number;
}): Candidates => {
  const used = new Set(Object.values(input.profiles).flat().map(modelOf));
  const families = new Set([...used].map(familyOf));

  const members = [...input.served]
    .filter((model) => families.has(familyOf(model)))
    .toSorted();

  const { known, now } = input;

  if (known === undefined)
    return {
      fresh: [],
      ready: [],
      next: Object.fromEntries(
        members.map((model) => [model, { firstSeen: now, ready: true }]),
      ),
    };

  const fresh: Array<string> = [];
  const ready: Array<string> = [];
  const next: Record<string, Seen> = {};

  for (const model of members) {
    const seen = known[model];

    if (seen === undefined) {
      if (used.has(model)) next[model] = { firstSeen: now, ready: true };
      else {
        fresh.push(model);
        next[model] = { firstSeen: now };
      }
    } else if (seen.ready !== true && now - seen.firstSeen >= readyAfter) {
      ready.push(model);
      next[model] = { firstSeen: seen.firstSeen, ready: true };
    } else next[model] = seen;
  }

  return { fresh, ready, next };
};

/** The calendar month of a time, `2026-12`, in UTC. */
export const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7);

/** Whether the monthly pass is due: the month isn't the one last marked. */
export const monthlyDue = (last: string | undefined, now: number) =>
  last !== monthOf(now);
