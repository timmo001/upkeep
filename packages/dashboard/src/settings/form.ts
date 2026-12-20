/**
 * The settings and model profiles as the sheet's fields hold them (text, for
 * every input), and back: `toForm` fills the fields from what the server
 * holds, `candidate` makes what the server would be sent from them, to be
 * decoded against the real schema, so the fields can never say more than a
 * `Settings` or `Profiles` can. Pure, and property-tested as a round trip.
 */
import type { Profiles, Settings } from "@upkeep/api/infra/Schema";
import type { Role } from "@upkeep/api/sessions/Schema";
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
  readonly summaryOn: boolean;
  readonly summaryAt: string;
  readonly checkOn: boolean;
  readonly checkCron: string;
  readonly batchEntries: string;
  readonly batchHours: string;
  readonly follows: boolean;
  readonly days: ReadonlyArray<string>;
  readonly start: string;
  readonly end: string;
  readonly opener: string;
  /** Herdr workspace per coordinator id. */
  readonly spaces: Readonly<Record<string, string>>;
  readonly fresh: string;
  readonly kept: string;
  readonly repos: string;
  readonly pushFirst: string;
  readonly interests: string;
}

export const toForm = (settings: Settings): SettingsForm => ({
  summaryOn: settings.dailySummary.enabled,
  summaryAt: settings.dailySummary.at,
  checkOn: settings.decisionCheck.enabled,
  checkCron: settings.decisionCheck.cron,
  batchEntries: String(settings.wikiBatch.entries),
  batchHours: String(settings.wikiBatch.hours),
  follows: settings.quietFollowsWorkTime,
  days: settings.workTime.days,
  start: settings.workTime.start,
  end: settings.workTime.end,
  opener: settings.terminalOpener ?? "",
  spaces: settings.herdrSpaces,
  fresh: String(settings.freshSessionDays),
  kept: String(settings.backupsKept),
  repos: settings.repos.join("\n"),
  pushFirst: settings.pushFirst.join("\n"),
  interests: settings.interests.join("\n"),
});

/** A field's number: blank is `NaN`, not `0`, so clearing it fails validation. */
const int = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));

/** What to decode as `Settings`: numbers that aren't numbers come out as `NaN`, which fails. */
export const candidate = (form: SettingsForm) => {
  const base = {
    dailySummary: { enabled: form.summaryOn, at: form.summaryAt.trim() },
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
  };

  return form.opener.trim() === ""
    ? base
    : { ...base, terminalOpener: form.opener };
};

export interface ProfilesForm {
  readonly roles: Readonly<Record<string, string>>;
  /** Overrides per coordinator id; empty means none. */
  readonly overrides: Readonly<Record<string, string>>;
}

export const toProfilesForm = (profiles: Profiles): ProfilesForm => ({
  roles: profiles.roles,
  overrides: profiles.coordinators,
});

export const profilesCandidate = (form: ProfilesForm) => ({
  roles: Object.fromEntries(
    roles.map((role) => [role, (form.roles[role] ?? "").trim()] as const),
  ),
  coordinators: Object.fromEntries(
    Object.entries(form.overrides)
      .map(([id, profile]) => [id, profile.trim()] as const)
      .filter(([, profile]) => profile !== ""),
  ),
});
