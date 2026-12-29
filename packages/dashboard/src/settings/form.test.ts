/**
 * Properties of the Settings fields: for any settings the server holds, the
 * fields it fills decode back to the same settings (every field round-trips),
 * likewise the model profiles and a coordinator's remit, so saving what he
 * didn't touch never changes anything.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Profiles, Settings, SettingsSave } from "@upkeep/api/infra/Schema";
import { Remit } from "@upkeep/api/coordinators/Schema";
import { Option, Schema, Struct } from "effect";
import {
  candidate,
  profilesCandidate,
  roles,
  sameProfilesForm,
  toForm,
  toProfilesForm,
  weekdays,
  withEntry,
  withEntryAt,
  withEntryMoved,
  withoutEntry,
} from "./form.ts";
import { parseRemit, remitTexts } from "./remit.ts";

const decodeSettings = Schema.decodeUnknownOption(Settings);
const decodeSave = Schema.decodeUnknownOption(SettingsSave);
const decodeProfiles = Schema.decodeUnknownOption(Profiles);
const decodeRemit = Schema.decodeUnknownOption(Remit);

const slugs = ["a/one", "a/two", "b/three", "home-assistant/core"];
const words = ["alpha", "beta gamma", "x", "catch up on Rust"];
const times = ["07:00", "21:30", "00:00", "22:15"];
const models = ["github-copilot/claude-opus-5.5#high", "openai/gpt-5", "x/y"];

const some = <T>(pool: ReadonlyArray<T>) =>
  gen.array(gen.constantFrom(...pool), { minLength: 0, maxLength: 4 });

const settings = gen.record({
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
  owner: gen.option(gen.constantFrom("Sam", "Alex")),
  ownerPerson: gen.option(gen.constantFrom("person.sam", "person.alex")),
  speakers: some(["assist_satellite.kitchen", "assist_satellite.hall"]),
  machine: gen.option(gen.constantFrom("desk", "server")),
  home: gen.option(gen.constantFrom("upkeep", "home")),
});

propTest(
  "every settings field round-trips through the form",
  property(settings, (value) => {
    const base = {
      dailySummary: { enabled: true },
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
      ...(value.owner !== null && { ownerName: value.owner }),
      ...(value.ownerPerson !== null && { ownerPerson: value.ownerPerson }),
      ...(value.speakers.length > 0 && {
        speakers: [...new Set(value.speakers)],
      }),
      ...(value.machine !== null && { coordinatorMachine: value.machine }),
      ...(value.home !== null && { homeCoordinator: value.home }),
    };

    const held = decodeSettings(
      value.opener === null ? base : { ...base, terminalOpener: value.opener },
    );

    expect(Option.isSome(held)).toBe(true);

    if (Option.isNone(held)) return;

    const back = decodeSave(candidate(toForm(held.value)));

    // A blank one is cleared in words, since leaving it out would keep it, and the form has no summary switch
    expect(Option.getOrUndefined(back)).toEqual({
      ...Struct.omit(held.value, ["dailySummary"]),
      coordinatorMachine: held.value.coordinatorMachine ?? null,
      homeCoordinator: held.value.homeCoordinator ?? null,
    });
  }),
);

const modelLists = gen.array(gen.constantFrom(...models), {
  minLength: 1,
  maxLength: 3,
});

propTest(
  "the model lists round-trip, and an override with no model left is none",
  property(
    gen.array(modelLists, { minLength: roles.length, maxLength: roles.length }),
    some(["general", "upkeep"]),
    some(["a/one", "b/two"]),
    gen.array(gen.bool(), { minLength: roles.length, maxLength: roles.length }),
    (picked, overridden, repos, set) => {
      const lists = Object.fromEntries(
        roles.flatMap((role, index) =>
          set[index] === true ? [[role, picked[index]]] : [],
        ),
      );

      const used = Object.keys(lists).length > 0;

      const held = decodeProfiles({
        roles: Object.fromEntries(
          roles.map((role, index) => [role, picked[index]]),
        ),
        coordinators: Object.fromEntries(
          used ? [...new Set(overridden)].map((id) => [id, lists]) : [],
        ),
        repos: Object.fromEntries(
          used ? [...new Set(repos)].map((slug) => [slug, lists]) : [],
        ),
      });

      expect(Option.isSome(held)).toBe(true);

      if (Option.isNone(held)) return;

      const form = toProfilesForm(held.value);

      expect(
        Option.getOrUndefined(decodeProfiles(profilesCandidate(form))),
      ).toEqual(held.value);

      const blanked = (each: typeof form.overrides) =>
        Object.fromEntries(
          Object.entries(each).map(([id, byRole]) => [
            id,
            Object.fromEntries(
              Object.entries(byRole).map(([role, list]) => [
                role,
                list.map(() => "  "),
              ]),
            ),
          ]),
        );

      const cleared = profilesCandidate({
        ...form,
        overrides: blanked(form.overrides),
        repos: blanked(form.repos),
      });

      expect(cleared.coordinators).toEqual({});
      expect(cleared.repos).toEqual({});
    },
  ),
);

propTest(
  "a model is added, removed and moved without losing or repeating another, and an end stays put",
  property(
    gen.array(gen.constantFrom(...models), { minLength: 1, maxLength: 5 }),
    gen.int({ min: 0, max: 4 }),
    gen.constantFrom(-1, 1),
    (list, at, by) => {
      const index = Math.min(at, list.length - 1);
      const moved = withEntryMoved(list, index, by);

      expect(moved.toSorted()).toEqual(list.toSorted());

      if (index + by < 0 || index + by >= list.length)
        expect(moved).toEqual(list);
      else expect(moved[index + by]).toEqual(list[index]);

      expect(withEntry(list)).toEqual([...list, ""]);
      expect(withoutEntry(list, index)).toHaveLength(list.length - 1);
      expect(withEntryAt(list, index, "x/z")[index]).toBe("x/z");
    },
  ),
);

test("a blank entry counts as an edit, and the order coordinators were added in doesn't", () => {
  const held = decodeProfiles({
    roles: Object.fromEntries(roles.map((role) => [role, ["x/y"]])),
    coordinators: {
      a: { builder: ["x/y"] },
      b: { builder: ["x/y"] },
    },
  });

  expect(Option.isSome(held)).toBe(true);

  if (Option.isNone(held)) return;

  const form = toProfilesForm(held.value);

  expect(sameProfilesForm(form, toProfilesForm(held.value))).toBe(true);
  expect(
    sameProfilesForm(form, {
      ...form,
      overrides: { b: form.overrides["b"] ?? {}, a: form.overrides["a"] ?? {} },
    }),
  ).toBe(true);
  expect(
    sameProfilesForm(form, {
      ...form,
      roles: { ...form.roles, builder: withEntry(form.roles["builder"] ?? []) },
    }),
  ).toBe(false);
});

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
  dailySummary: { enabled: true },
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

      expect(Option.isNone(decodeSave(candidate(cleared)))).toBe(true);
    },
  ),
);
