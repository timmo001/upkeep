/**
 * Settings, the model profiles map and the recommendations record: each one
 * JSON value in the `settings` table, under `settings`, `profiles` and
 * `recommendations`. With no row, reads answer the defaults without writing
 * them. Every change to settings or profiles writes a notable `system` log
 * row, so what the user changed shows in the Log.
 */
import {
  Profiles as ProfilesSchema,
  Settings as SettingsSchema,
  SettingsRefused,
  resolveLoadLimits,
  type LoadLimits,
  type Profiles,
  type Settings,
  type SettingsSave,
} from "@upkeep/api/infra/Schema";
import { MachineId } from "@upkeep/api/ids";
import {
  emptyRecommendations,
  Recommendations as RecommendationsSchema,
  type Recommendations,
} from "@upkeep/api/infra/Recommendations";
import * as Log from "@upkeep/api/log/Service";
import { Effect, Equal, Schema, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { orDieSql } from "../store/Store.ts";
import { defaultProfiles } from "./profiles.ts";

/** The defaults `settings()` answers with no row. */
export const defaultSettings: Settings = {
  decisionCheck: { enabled: true, cron: "0 8 * * 1" },
  wikiBatch: { entries: 10, hours: 24 },
  quietFollowsWorkTime: true,
  workTime: {
    days: ["mon", "tue", "wed", "thu", "fri"],
    start: "07:00",
    end: "22:00",
  },
  herdrSpaces: {},
  freshSessionDays: 7,
  backupsKept: 7,
  repos: [],
  pushFirst: [],
  interests: [],
};

const settingsJson = Schema.fromJsonString(SettingsSchema);
const profilesJson = Schema.fromJsonString(ProfilesSchema);
const recommendationsJson = Schema.fromJsonString(RecommendationsSchema);

/** The keys whose values differ between two records, sorted. */
const changedKeys = <T extends object>(previous: T, next: T, prefix = "") =>
  [...new Set([...Struct.keys(previous), ...Struct.keys(next)])]
    .filter((key) => !Equal.equals(previous[key], next[key]))
    .toSorted()
    .map((key) => `${prefix}${key}`);

const list = (keys: ReadonlyArray<string>) =>
  keys.length === 0 ? "none" : keys.join(", ");

/** Why load limits can't work, if they can't. The floors keep the lower limits a machine calms down under above zero. */
const unworkable = (limits: ReturnType<typeof resolveLoadLimits>) => {
  const {
    full,
    stressed,
    processorWaiting,
    opencodeAnswerSeconds,
    inUse,
    minFreeDiskGb,
  } = limits;

  if ([full.memory, full.swap, stressed.memory, stressed.swap].some(over100))
    return "A memory or swap limit can't be over 100%";

  if ([processorWaiting, inUse?.processorWaiting ?? 0].some(over100))
    return "A processor waiting limit can't be over 100%";

  if (full.memory < 10 || full.swap < 15 || processorWaiting < 1)
    return "Full can't be under 10% memory, 15% swap or 1% waiting";

  if (opencodeAnswerSeconds < 0.1)
    return "OpenCode's answer limit can't be under 0.1 s";

  if (stressed.memory < full.memory || stressed.swap < full.swap)
    return "Stressed can't be under full";

  if (inUse !== undefined && (inUse.memory < 10 || inUse.processorWaiting < 1))
    return "While in use, full can't be under 10% memory or 1% waiting";

  if (
    inUse !== undefined &&
    (inUse.memory > full.memory || inUse.processorWaiting > processorWaiting)
  )
    return "While in use, full can't be over what it is otherwise";

  if (minFreeDiskGb < 0) return "The free disk floor can't be under 0";

  return undefined;
};

/** The general limits' fault, or the first machine's whose own limits don't work over them. */
const senseless = (limits: LoadLimits) =>
  unworkable(resolveLoadLimits(limits)) ??
  Object.keys(limits.machines ?? {}).flatMap((machine) => {
    const why = unworkable(resolveLoadLimits(limits, MachineId.make(machine)));

    return why === undefined ? [] : [`${why}, for ${machine}`];
  })[0];

const over100 = (percent: number) => percent > 100;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const log = yield* Log.Service;

  const read = <A>(key: string, decode: (text: string) => A, fallback: A) =>
    sql<{
      readonly value: string;
    }>`SELECT value FROM settings WHERE key = ${key}`.pipe(
      Effect.map((rows) => {
        const row = rows[0];

        return row === undefined ? fallback : decode(row.value);
      }),
      orDieSql,
    );

  const write = (key: string, value: string) =>
    sql`INSERT INTO settings (key, value) VALUES (${key}, ${value})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`.pipe(orDieSql);

  const settings = Effect.fn("Settings.settings")(function* () {
    return yield* read(
      "settings",
      Schema.decodeSync(settingsJson),
      defaultSettings,
    );
  });

  const setSettings = Effect.fn("Settings.setSettings")(function* (
    input: SettingsSave,
  ) {
    const previous = yield* settings();

    // Settings are saved whole, so one stale save could wipe the list
    if (previous.repos.length > 0 && input.repos.length === 0)
      return yield* new SettingsRefused({
        message:
          "This would empty the list of repositories Upkeep follows, and every sweep would stop, so nothing was saved. Keep at least one repository.",
      });

    // Left out keeps what's stored; `null` clears it
    const {
      coordinatorMachine = previous.coordinatorMachine ?? null,
      homeCoordinator = previous.homeCoordinator ?? null,
      loadLimits: saved = previous.loadLimits ?? null,
      marks = previous.marks ?? null,
      ciChecks = previous.ciChecks ?? null,
      ...rest
    } = input;

    // The same within the limits, for a client from before the later ones
    const {
      full: _full,
      stressed: _stressed,
      ...later
    } = previous.loadLimits ?? {};

    const loadLimits = saved === null ? null : { ...later, ...saved };

    const refused = loadLimits === null ? undefined : senseless(loadLimits);

    if (refused !== undefined)
      return yield* new SettingsRefused({
        message: `${refused}, so nothing was saved.`,
      });

    const next: Settings = {
      ...rest,
      ...(coordinatorMachine !== null && { coordinatorMachine }),
      ...(homeCoordinator !== null && { homeCoordinator }),
      ...(loadLimits !== null && { loadLimits }),
      ...(marks !== null && { marks }),
      ...(ciChecks !== null && { ciChecks }),
    };

    yield* write("settings", Schema.encodeSync(settingsJson)(next));

    yield* log.append({
      kind: "system",
      text: `Settings changed: ${list(changedKeys(previous, next))}`,
      notable: true,
      level: "info",
    });

    return yield* settings();
  });

  const profiles = Effect.fn("Settings.profiles")(function* () {
    return yield* read(
      "profiles",
      Schema.decodeSync(profilesJson),
      defaultProfiles,
    );
  });

  const setProfiles = Effect.fn("Settings.setProfiles")(function* (
    input: Profiles,
  ) {
    const previous = yield* profiles();

    yield* write("profiles", Schema.encodeSync(profilesJson)(input));

    yield* log.append({
      kind: "system",
      text: `Model profiles changed: ${list([
        ...changedKeys(previous.roles, input.roles, "roles."),
        ...changedKeys(
          previous.coordinators,
          input.coordinators,
          "coordinators.",
        ),
        ...changedKeys(previous.repos, input.repos, "repos."),
      ])}`,
      notable: true,
      level: "info",
    });

    return yield* profiles();
  });

  const recommendations = Effect.fn("Settings.recommendations")(function* () {
    return yield* read(
      "recommendations",
      Schema.decodeSync(recommendationsJson),
      emptyRecommendations,
    );
  });

  // Written by model-check on every run, so it isn't a row in the Log
  const setRecommendations = Effect.fn("Settings.setRecommendations")(
    function* (input: Recommendations) {
      yield* write(
        "recommendations",
        Schema.encodeSync(recommendationsJson)(input),
      );

      return yield* recommendations();
    },
  );

  return {
    settings,
    setSettings,
    profiles,
    setProfiles,
    recommendations,
    setRecommendations,
  };
});
