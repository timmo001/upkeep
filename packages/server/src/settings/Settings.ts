/**
 * Settings and the model profiles map: each one JSON value in the `settings`
 * table, under `settings` and `profiles`. With no row, reads answer the
 * defaults without writing them. Every change writes a notable `system` log
 * row, so what he changed shows in the Log.
 */
import {
  Profiles as ProfilesSchema,
  Settings as SettingsSchema,
  type Profiles,
  type Settings,
} from "@upkeep/api/infra/Schema";
import * as Log from "@upkeep/api/log/Service";
import { Effect, Equal, Schema, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { orDieSql } from "../store/Store.ts";
import { defaultProfiles } from "./profiles.ts";

/** The defaults `settings()` answers with no row. */
export const defaultSettings: Settings = {
  dailySummary: { enabled: true, at: "21:30" },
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

/** The keys whose values differ between two records, sorted. */
const changedKeys = <T extends object>(previous: T, next: T, prefix = "") =>
  [...new Set([...Struct.keys(previous), ...Struct.keys(next)])]
    .filter((key) => !Equal.equals(previous[key], next[key]))
    .toSorted()
    .map((key) => `${prefix}${key}`);

const list = (keys: ReadonlyArray<string>) =>
  keys.length === 0 ? "none" : keys.join(", ");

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
    input: Settings,
  ) {
    const previous = yield* settings();

    yield* write("settings", Schema.encodeSync(settingsJson)(input));

    yield* log.append({
      kind: "system",
      text: `Settings changed: ${list(changedKeys(previous, input))}`,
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

  return { settings, setSettings, profiles, setProfiles };
});
