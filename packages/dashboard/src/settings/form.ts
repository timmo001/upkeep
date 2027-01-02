/**
 * The settings and model profiles as the sheet's fields hold them (text, for
 * every input), and back: `toForm` fills the fields from what the server
 * holds, `candidate` makes what the server would be sent from them, to be
 * decoded against the real schema, so the fields can never say more than a
 * `Settings` or `Profiles` can. Pure, and property-tested as a round trip.
 */
import {
  MachineLimits,
  type Profiles,
  type Settings,
  type LoadLimits,
  resolveLoadLimits,
} from "@upkeep/api/infra/Schema";
import type { Role } from "@upkeep/api/sessions/Schema";
import { Option, Schema } from "effect";
import { lines } from "./remit.ts";

export const roles: ReadonlyArray<Role> = [
  "coordinator",
  "researcher",
  "investigator",
  "builder",
  "reviewer",
  "quick",
];

export const weekdays = [
  { id: "mon", label: "Mon", name: "Monday" },
  { id: "tue", label: "Tue", name: "Tuesday" },
  { id: "wed", label: "Wed", name: "Wednesday" },
  { id: "thu", label: "Thu", name: "Thursday" },
  { id: "fri", label: "Fri", name: "Friday" },
  { id: "sat", label: "Sat", name: "Saturday" },
  { id: "sun", label: "Sun", name: "Sunday" },
] as const;

export interface SettingsForm {
  readonly checkOn: boolean;
  readonly checkCron: string;
  readonly batchEntries: string;
  readonly batchHours: string;
  readonly follows: boolean;
  readonly days: ReadonlyArray<string>;
  readonly start: string;
  readonly end: string;
  readonly opener: string;
  /** The machine coordinators run on, or blank. */
  readonly coordinatorMachine: string;
  /** Who answers the user, light users and speakers, or blank for General. */
  readonly homeCoordinator: string;
  /** Herdr workspace per coordinator id. */
  readonly spaces: Readonly<Record<string, string>>;
  readonly fresh: string;
  readonly kept: string;
  readonly repos: string;
  readonly pushFirst: string;
  readonly interests: string;
  /** The user's name, on Just ask and to a light user. */
  readonly owner: string;
  /** The user's Home Assistant person, or blank. */
  readonly ownerPerson: string;
  /** The satellites a reply to a light user is announced on. */
  readonly speakers: ReadonlyArray<string>;
}

export const toForm = (settings: Settings): SettingsForm => ({
  checkOn: settings.decisionCheck.enabled,
  checkCron: settings.decisionCheck.cron,
  batchEntries: String(settings.wikiBatch.entries),
  batchHours: String(settings.wikiBatch.hours),
  follows: settings.quietFollowsWorkTime,
  days: settings.workTime.days,
  start: settings.workTime.start,
  end: settings.workTime.end,
  opener: settings.terminalOpener ?? "",
  coordinatorMachine: settings.coordinatorMachine ?? "",
  homeCoordinator:
    settings.homeCoordinator === "general"
      ? ""
      : (settings.homeCoordinator ?? ""),
  spaces: settings.herdrSpaces,
  fresh: String(settings.freshSessionDays),
  kept: String(settings.backupsKept),
  repos: settings.repos.join("\n"),
  pushFirst: settings.pushFirst.join("\n"),
  interests: settings.interests.join("\n"),
  owner: settings.ownerName ?? "",
  ownerPerson: settings.ownerPerson ?? "",
  speakers: settings.speakers ?? [],
});

/** A field's number: blank is `NaN`, not `0`, so clearing it fails validation. */
const int = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));

/** The load limits as the Machines section's fields hold them. */
export interface LimitsForm {
  readonly busyMemory: string;
  readonly busySwap: string;
  readonly stressedMemory: string;
  readonly stressedSwap: string;
  readonly processorWaiting: string;
  readonly opencodeAnswer: string;
  readonly minFreeDisk: string;
}

/** The fields as they show: what `limits` leaves out shows its default. */
export const toLimitsForm = (limits: LoadLimits): LimitsForm => {
  const { processorWaiting, opencodeAnswerSeconds, minFreeDiskGb } =
    resolveLoadLimits(limits);

  return {
    busyMemory: String(limits.full.memory),
    busySwap: String(limits.full.swap),
    stressedMemory: String(limits.stressed.memory),
    stressedSwap: String(limits.stressed.swap),
    processorWaiting: String(processorWaiting),
    opencodeAnswer: String(opencodeAnswerSeconds),
    minFreeDisk: String(minFreeDiskGb),
  };
};

/**
 * The limits the fields say, or nothing when one isn't a number. A disk limit
 * `saved` leaves out stays out while its field still shows the default, so it
 * goes on following it. The machines' own limits are the server's to keep.
 */
export const fromLimitsForm = (
  form: LimitsForm,
  saved: LoadLimits,
): LoadLimits | undefined => {
  const limits = {
    full: { memory: int(form.busyMemory), swap: int(form.busySwap) },
    stressed: {
      memory: int(form.stressedMemory),
      swap: int(form.stressedSwap),
    },
    processorWaiting: int(form.processorWaiting),
    opencodeAnswerSeconds: int(form.opencodeAnswer),
  };

  const minFreeDiskGb = int(form.minFreeDisk);
  const shown = toLimitsForm(saved);

  return [
    ...Object.values(limits.full),
    ...Object.values(limits.stressed),
    limits.processorWaiting,
    limits.opencodeAnswerSeconds,
    minFreeDiskGb,
  ].every(Number.isFinite)
    ? {
        ...limits,
        ...((saved.minFreeDiskGb !== undefined ||
          form.minFreeDisk !== shown.minFreeDisk) && { minFreeDiskGb }),
      }
    : undefined;
};

/** A machine's own limits as its dialog holds them; an empty field is the general limit's. */
export interface MachineLimitsForm extends LimitsForm {
  readonly inUseMemory: string;
  readonly inUseProcessorWaiting: string;
}

const text = (value: number | undefined) =>
  value === undefined ? "" : String(value);

export const toMachineForm = (own: MachineLimits = {}): MachineLimitsForm => ({
  busyMemory: text(own.full?.memory),
  busySwap: text(own.full?.swap),
  stressedMemory: text(own.stressed?.memory),
  stressedSwap: text(own.stressed?.swap),
  processorWaiting: text(own.processorWaiting),
  opencodeAnswer: text(own.opencodeAnswerSeconds),
  inUseMemory: text(own.inUse?.memory),
  inUseProcessorWaiting: text(own.inUse?.processorWaiting),
  minFreeDisk: text(own.minFreeDiskGb),
});

/** The fields that say something, by the limit's name, or nothing when none does. */
const said = (fields: Readonly<Record<string, string>>) => {
  const entries = Object.entries(fields).flatMap(([key, value]) =>
    value.trim() === "" ? [] : [[key, int(value)] as const],
  );

  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

const decodeMachineLimits = Schema.decodeUnknownOption(MachineLimits);

/** The machine's own limits the fields say, or nothing when one isn't a number. */
export const fromMachineForm = (
  form: MachineLimitsForm,
): MachineLimits | undefined => {
  const full = said({ memory: form.busyMemory, swap: form.busySwap });

  const stressed = said({
    memory: form.stressedMemory,
    swap: form.stressedSwap,
  });

  const inUse = said({
    memory: form.inUseMemory,
    processorWaiting: form.inUseProcessorWaiting,
  });

  return Option.getOrUndefined(
    decodeMachineLimits({
      ...(full !== undefined && { full }),
      ...(stressed !== undefined && { stressed }),
      ...said({
        processorWaiting: form.processorWaiting,
        opencodeAnswerSeconds: form.opencodeAnswer,
        minFreeDiskGb: form.minFreeDisk,
      }),
      ...(inUse !== undefined && { inUse }),
    }),
  );
};

/** What to decode as `Settings`: numbers that aren't numbers come out as `NaN`, which fails. */
export const candidate = (form: SettingsForm) => {
  const base = {
    decisionCheck: { enabled: form.checkOn, cron: form.checkCron.trim() },
    wikiBatch: {
      entries: int(form.batchEntries),
      hours: int(form.batchHours),
    },
    quietFollowsWorkTime: form.follows,
    workTime: {
      days: form.days,
      start: form.start.trim(),
      end: form.end.trim(),
    },
    herdrSpaces: Object.fromEntries(
      Object.entries(form.spaces)
        .map(([id, space]) => [id, space.trim()] as const)
        .filter(([, space]) => space !== ""),
    ),
    freshSessionDays: int(form.fresh),
    backupsKept: int(form.kept),
    repos: lines(form.repos),
    pushFirst: lines(form.pushFirst),
    interests: lines(form.interests),
    ...(form.owner.trim() !== "" && { ownerName: form.owner.trim() }),
    ...(form.ownerPerson !== "" && { ownerPerson: form.ownerPerson }),
    ...(form.speakers.length > 0 && { speakers: form.speakers }),
    // Sent even when blank: a save keeps what's left out, and `null` clears it
    coordinatorMachine: form.coordinatorMachine || null,
    homeCoordinator: form.homeCoordinator || null,
  };

  return form.opener.trim() === ""
    ? base
    : { ...base, terminalOpener: form.opener };
};

/** Each role's models as picked, in order; an entry is blank while a new one is being chosen. */
export type Lists = Readonly<Record<string, ReadonlyArray<string>>>;

export interface ProfilesForm {
  /** The global list of each role. */
  readonly roles: Lists;
  /** Each coordinator's lists, by id, for the roles it sets. */
  readonly overrides: Readonly<Record<string, Lists>>;
  /** Each repository's lists, by slug, for the roles it sets. */
  readonly repos: Readonly<Record<string, Lists>>;
}

const listsOf = (
  held: Readonly<Partial<Record<Role, ReadonlyArray<string>>>>,
): Lists =>
  Object.fromEntries(
    roles.flatMap((role) => {
      const list = held[role];

      return list === undefined ? [] : [[role, list] as const];
    }),
  );

const eachListsOf = (
  held: Readonly<
    Record<string, Readonly<Partial<Record<Role, ReadonlyArray<string>>>>>
  >,
) =>
  Object.fromEntries(
    Object.entries(held).map(([id, lists]) => [id, listsOf(lists)] as const),
  );

export const toProfilesForm = (profiles: Profiles): ProfilesForm => ({
  roles: listsOf(profiles.roles),
  overrides: eachListsOf(profiles.coordinators),
  repos: eachListsOf(profiles.repos),
});

/** The list with a blank entry at its end, for a model to be chosen. */
export const withEntry = (list: ReadonlyArray<string>) => [...list, ""];

export const withoutEntry = (list: ReadonlyArray<string>, index: number) =>
  list.filter((_, at) => at !== index);

export const withEntryAt = (
  list: ReadonlyArray<string>,
  index: number,
  entry: string,
) => list.map((each, at) => (at === index ? entry : each));

/** The entry at `index` moved one place up (`-1`) or down (`1`); a list's ends stay where they are. */
export const withEntryMoved = (
  list: ReadonlyArray<string>,
  index: number,
  by: -1 | 1,
) => {
  const to = index + by;

  if (index < 0 || index >= list.length || to < 0 || to >= list.length)
    return list;

  return list.map((each, at) =>
    at === index
      ? (list[to] ?? each)
      : at === to
        ? (list[index] ?? each)
        : each,
  );
};

const kept = (list: ReadonlyArray<string>) =>
  list.flatMap((entry) => (entry.trim() === "" ? [] : [entry.trim()]));

/** The roles of an override that hold a model: the others use the list one level up. */
const setLists = (lists: Lists) =>
  Object.fromEntries(
    roles.flatMap((role) => {
      const list = kept(lists[role] ?? []);

      return list.length === 0 ? [] : [[role, list] as const];
    }),
  );

const setEachLists = (each: Readonly<Record<string, Lists>>) =>
  Object.fromEntries(
    Object.entries(each)
      .flatMap(([id, lists]) => {
        const found = setLists(lists);

        return Object.keys(found).length > 0 ? [[id, found] as const] : [];
      })
      .toSorted(([a], [b]) => a.localeCompare(b)),
  );

/** What to decode as `Profiles`: blank entries are dropped, and an override with no model left is none. */
export const profilesCandidate = (form: ProfilesForm) => ({
  roles: Object.fromEntries(
    roles.map((role) => [role, kept(form.roles[role] ?? [])] as const),
  ),
  coordinators: setEachLists(form.overrides),
  repos: setEachLists(form.repos),
});

const keyed = (each: Readonly<Record<string, Lists>>) =>
  Object.entries(each)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([id, lists]) => [id, roles.map((role) => lists[role] ?? [])]);

/** Whether two forms say the same, whatever order their coordinators and repositories were added in; a blank entry counts. */
export const sameProfilesForm = (a: ProfilesForm, b: ProfilesForm) =>
  JSON.stringify([
    roles.map((role) => a.roles[role] ?? []),
    keyed(a.overrides),
    keyed(a.repos),
  ]) ===
  JSON.stringify([
    roles.map((role) => b.roles[role] ?? []),
    keyed(b.overrides),
    keyed(b.repos),
  ]);
