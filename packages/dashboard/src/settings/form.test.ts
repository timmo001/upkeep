/**
 * Properties of the Settings fields: for any settings the server holds, the
 * fields it fills decode back to the same settings (every field round-trips),
 * likewise the model profiles and a coordinator's remit, so saving what he
 * didn't touch never changes anything.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Profiles, Settings } from "@upkeep/api/infra/Schema";
import { Remit } from "@upkeep/api/coordinators/Schema";
import { Option, Schema } from "effect";
import {
  candidate,
  profilesCandidate,
  roles,
  toForm,
  toProfilesForm,
  weekdays,
} from "./form.ts";
import { parseRemit, remitTexts } from "./remit.ts";

const decodeSettings = Schema.decodeUnknownOption(Settings);
const decodeProfiles = Schema.decodeUnknownOption(Profiles);
const decodeRemit = Schema.decodeUnknownOption(Remit);

const slugs = ["a/one", "a/two", "b/three", "home-assistant/core"];
const words = ["alpha", "beta gamma", "x", "catch up on Rust"];
const times = ["07:00", "21:30", "00:00", "22:15"];
const models = ["github-copilot/claude-opus-5.5#high", "openai/gpt-5", "x/y"];

const some = <T>(pool: ReadonlyArray<T>) =>
  gen.array(gen.constantFrom(...pool), { minLength: 0, maxLength: 4 });

const settings = gen.record({
  summaryOn: gen.bool(),
  summaryAt: gen.constantFrom(...times),
  checkOn: gen.bool(),
  checkCron: gen.constantFrom("0 8 * * 1", "*/5 * * * *"),
  entries: gen.int({ min: 1, max: 50 }),
  hours: gen.int({ min: 1, max: 72 }),
  follows: gen.bool(),
  days: some(weekdays.map((day) => day.id)),
  start: gen.constantFrom(...times),
  end: gen.constantFrom(...times),
  opener: gen.option(gen.constantFrom("kitty -e", "foot")),
  spaces: some(["general", "upkeep"]),
  fresh: gen.int({ min: 1, max: 30 }),
  kept: gen.int({ min: 1, max: 30 }),
  repos: some(slugs),
  pushFirst: some(slugs),
  interests: some(words),
});

propTest(
  "every settings field round-trips through the form",
  property(settings, (value) => {
    const base = {
      dailySummary: { enabled: value.summaryOn, at: value.summaryAt },
      decisionCheck: { enabled: value.checkOn, cron: value.checkCron },
      wikiBatch: { entries: value.entries, hours: value.hours },
      quietFollowsWorkTime: value.follows,
      workTime: {
        days: [...new Set(value.days)],
        start: value.start,
        end: value.end,
      },
      herdrSpaces: Object.fromEntries(
        [...new Set(value.spaces)].map((id) => [id, `${id} space`]),
      ),
      freshSessionDays: value.fresh,
      backupsKept: value.kept,
      repos: [...new Set(value.repos)],
      pushFirst: [...new Set(value.pushFirst)],
      interests: [...new Set(value.interests)],
    };

    const held = decodeSettings(
      value.opener === null ? base : { ...base, terminalOpener: value.opener },
    );

    expect(Option.isSome(held)).toBe(true);

    if (Option.isNone(held)) return;

    const back = decodeSettings(candidate(toForm(held.value)));

    expect(Option.getOrUndefined(back)).toEqual(held.value);
  }),
);

propTest(
  "the model profiles round-trip, and an empty override is none",
  property(
    gen.array(gen.constantFrom(...models), {
      minLength: roles.length,
      maxLength: roles.length,
    }),
    some(["general", "upkeep"]),
    (picked, overridden) => {
      const held = decodeProfiles({
        roles: Object.fromEntries(
          roles.map((role, index) => [role, picked[index]]),
        ),
        coordinators: Object.fromEntries(
          [...new Set(overridden)].map((id) => [id, "x/y"]),
        ),
      });

      expect(Option.isSome(held)).toBe(true);

      if (Option.isNone(held)) return;

      const form = toProfilesForm(held.value);

      expect(
        Option.getOrUndefined(decodeProfiles(profilesCandidate(form))),
      ).toEqual(held.value);

      const cleared = profilesCandidate({
        ...form,
        overrides: Object.fromEntries(
          Object.keys(form.overrides).map((id) => [id, "  "]),
        ),
      });

      expect(cleared.coordinators).toEqual({});
    },
  ),
);

propTest(
  "a remit round-trips through its text",
  property(
    some(slugs),
    some(["a/*", "home-assistant/*"]),
    some(["m1", "m2"]),
    some(["wiki", "releases"]),
    (repos, ownerGlobs, machines, topics) => {
      const held = decodeRemit({
        repos: [...new Set(repos)],
        ownerGlobs: [...new Set(ownerGlobs)],
        paths: [],
        machines: [...new Set(machines)],
        topics: [...new Set(topics)],
      });

      expect(Option.isSome(held)).toBe(true);

      if (Option.isNone(held)) return;

      const parsed = parseRemit(remitTexts(held.value));

      expect(parsed.error).toBeUndefined();
      expect(parsed.remit).toEqual(held.value);
    },
  ),
);

const fixed = decodeSettings({
  dailySummary: { enabled: true, at: "07:00" },
  decisionCheck: { enabled: true, cron: "0 8 * * 1" },
  wikiBatch: { entries: 5, hours: 4 },
  quietFollowsWorkTime: false,
  workTime: { days: ["mon"], start: "09:00", end: "17:00" },
  herdrSpaces: {},
  freshSessionDays: 7,
  backupsKept: 7,
  repos: [],
  pushFirst: [],
  interests: [],
});

propTest(
  "a cleared number field fails to decode instead of saving 0",
  property(
    gen.constantFrom("batchEntries", "batchHours", "fresh", "kept"),
    gen.constantFrom("", " ", "  "),
    (field, blank) => {
      expect(Option.isSome(fixed)).toBe(true);

      if (Option.isNone(fixed)) return;

      const cleared = { ...toForm(fixed.value), [field]: blank };

      expect(Option.isNone(decodeSettings(candidate(cleared)))).toBe(true);
    },
  ),
);
