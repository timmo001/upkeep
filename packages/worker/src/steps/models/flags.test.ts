/**
 * The model check's decisions as properties, and the cases lifted from the
 * old model-check job as named examples: a served model matching its profile
 * raises nothing; a variant is set aside to compare ids but a different
 * variant is a contradiction; a first run remembers what's served and finds
 * nothing new; a candidate is called ready once, two weeks after it was
 * first seen; a model in a profile is never a candidate.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  candidates,
  contradicts,
  familyOf,
  monthlyDue,
  monthOf,
  placeFlags,
  readyAfter,
  type Place,
  type Profiles,
} from "./flags.ts";

const profiles: Profiles = {
  coordinator: "anthropic/claude-opus-5#high",
  researcher: "openai/gpt-6",
  investigator: "anthropic/claude-opus-5",
  builder: "anthropic/claude-sonnet-5",
  reviewer: "openai/gpt-6#high",
  quick: "anthropic/claude-haiku-5",
};

const everyProfile = new Set([
  "anthropic/claude-opus-5",
  "openai/gpt-6",
  "anthropic/claude-sonnet-5",
  "anthropic/claude-haiku-5",
]);

test("a family is the id up to its first version number", () => {
  expect(familyOf("anthropic/claude-opus-5.5")).toBe("anthropic/claude-opus");
  expect(familyOf("openai/gpt-6#high")).toBe("openai/gpt");
  expect(familyOf("anthropic/claude-sonnet-5")).toBe("anthropic/claude-sonnet");
});

test("a family keeps a provider whose name has a digit", () => {
  expect(familyOf("302ai/gpt-5")).toBe("302ai/gpt");
  expect(familyOf("302ai/gpt-6#high")).toBe("302ai/gpt");
  expect(familyOf("gpt-6")).toBe("gpt");
});

test("a variant is set aside to compare models, but a different one contradicts", () => {
  expect(contradicts("openai/gpt-6", "openai/gpt-6#high")).toBe(false);
  expect(contradicts("openai/gpt-6#high", "openai/gpt-6#high")).toBe(false);
  expect(contradicts("openai/gpt-6#low", "openai/gpt-6#high")).toBe(true);
  expect(contradicts("openai/gpt-5", "openai/gpt-6")).toBe(true);
});

test("places raise what is unserved, gone, contradicting or split", () => {
  const places: ReadonlyArray<Place> = [
    { place: "a:one", model: "openai/gpt-6", role: "researcher" },
    { place: "a:two", model: "openai/gpt-5", role: "researcher" },
    { place: "a:three", model: "x/missing", role: "quick" },
    { place: "a:cat", model: "x/old", catalogue: true },
    { place: "a:fine", model: "anthropic/claude-haiku-5" },
  ];

  const flags = placeFlags(
    places,
    new Set([...everyProfile, "openai/gpt-5"]),
    profiles,
  );

  expect(flags.map((flag) => `${flag.kind}`)).toEqual([
    "contradiction",
    "unserved",
    "contradiction",
    "gone",
    "split",
  ]);
});

test("a model already in any of a role's lists is in use, not a candidate", () => {
  const lists = {
    ...profiles,
    builder: ["anthropic/claude-sonnet-5", "openai/gpt-7"],
  };

  const served = new Set([...everyProfile, "openai/gpt-7"]);
  const found = candidates({ served, profiles: lists, known: {}, now: 5_000 });

  expect(found.fresh).toEqual([]);
});

test("a first run remembers what's served, and finds nothing new", () => {
  const found = candidates({
    served: new Set([...everyProfile, "anthropic/claude-opus-6"]),
    profiles,
    known: undefined,
    now: 1_000,
  });

  expect(found.fresh).toEqual([]);
  expect(found.ready).toEqual([]);
  expect(found.next["anthropic/claude-opus-6"]).toEqual({
    firstSeen: 1_000,
    ready: true,
  });
});

test("a new model in a role's family is fresh, then ready two weeks later, once", () => {
  const served = new Set([...everyProfile, "anthropic/claude-opus-6"]);
  const first = candidates({ served, profiles, known: {}, now: 5_000 });

  expect(first.fresh).toEqual(["anthropic/claude-opus-6"]);

  const early = candidates({
    served,
    profiles,
    known: first.next,
    now: 5_000 + readyAfter - 1,
  });

  expect(early.ready).toEqual([]);

  const due = candidates({
    served,
    profiles,
    known: first.next,
    now: 5_000 + readyAfter,
  });

  expect(due.ready).toEqual(["anthropic/claude-opus-6"]);

  const after = candidates({
    served,
    profiles,
    known: due.next,
    now: 5_000 + readyAfter * 3,
  });

  expect(after.ready).toEqual([]);
  expect(after.fresh).toEqual([]);
});

test("a served model outside every role's family isn't a candidate", () => {
  const found = candidates({
    served: new Set([...everyProfile, "google/gemini-3"]),
    profiles,
    known: {},
    now: 1,
  });

  expect(found.fresh).toEqual([]);
});

test("the monthly pass is due when the month isn't the one marked", () => {
  const now = Date.UTC(2026, 11, 19);

  expect(monthOf(now)).toBe("2026-12");
  expect(monthlyDue(undefined, now)).toBe(true);
  expect(monthlyDue("2026-11", now)).toBe(true);
  expect(monthlyDue("2026-12", now)).toBe(false);
});

propTest(
  "the monthly pass is due exactly once per calendar month",
  property(
    gen.int({ min: 0, max: 40 }),
    gen.array(gen.int({ min: 0, max: 400 }), { minLength: 1, maxLength: 10 }),
    (first, offsets) => {
      const day = 24 * 60 * 60 * 1000;
      const origin = Date.UTC(2026, 0, 1);

      let marked: string | undefined;
      let passes = 0;

      for (const offset of [
        first,
        ...offsets.map((each) => first + each),
      ].toSorted((a, b) => a - b)) {
        const now = origin + offset * day;

        if (monthlyDue(marked, now)) {
          passes += 1;
          marked = monthOf(now);
        }

        expect(monthlyDue(marked, now)).toBe(false);
      }

      const months = new Set(
        [first, ...offsets.map((each) => first + each)].map((offset) =>
          monthOf(origin + offset * day),
        ),
      );

      expect(passes).toBe(months.size);
    },
  ),
);

const model = gen.constantFrom(
  "anthropic/claude-opus-5",
  "anthropic/claude-opus-6",
  "anthropic/claude-sonnet-5",
  "openai/gpt-6",
  "openai/gpt-7",
  "x/other",
);

test("a model OpenCode marks retired is flagged where it's in use, never as a catalogue entry", () => {
  const places: ReadonlyArray<Place> = [
    { place: "profile:builder", model: "anthropic/claude-sonnet-5" },
    { place: "profile:reviewer", model: "openai/gpt-6#high" },
    { place: "a:cat", model: "anthropic/claude-haiku-5", catalogue: true },
  ];

  const flags = placeFlags(
    places,
    everyProfile,
    profiles,
    new Set(["anthropic/claude-sonnet-5", "anthropic/claude-haiku-5"]),
  );

  expect(flags).toEqual([
    {
      kind: "retired",
      place: "profile:builder",
      model: "anthropic/claude-sonnet-5",
    },
  ]);
});

const variant = gen.constantFrom("", "#high", "#low");

propTest(
  "a model is only ever a candidate once it's served, in a family, and not in a profile",
  property(
    gen.array(model, { maxLength: 6 }),
    gen.int({ min: 0, max: readyAfter * 3 }),
    (served, later) => {
      const first = candidates({
        served: new Set(served),
        profiles,
        known: {},
        now: 0,
      });

      for (const each of first.fresh) {
        expect(served.some((model) => model === each)).toBe(true);
        expect(everyProfile.has(each)).toBe(false);
      }

      const second = candidates({
        served: new Set(served),
        profiles,
        known: first.next,
        now: later,
      });

      expect(second.fresh).toEqual([]);

      // Ready exactly when two weeks have passed, and never again once it is
      if (second.ready.length > 0)
        expect(later).toBeGreaterThanOrEqual(readyAfter);

      const third = candidates({
        served: new Set(served),
        profiles,
        known: second.next,
        now: later + readyAfter,
      });

      for (const each of third.ready) expect(second.ready).not.toContain(each);
    },
  ),
);

propTest(
  "a place on its role's profile, served, raises nothing",
  property(variant, (suffix) => {
    const flags = placeFlags(
      [
        {
          place: "a:x",
          model: `openai/gpt-6${suffix}`,
          role: "researcher",
        },
      ],
      everyProfile,
      profiles,
    );

    expect(flags.map((flag) => flag.kind)).toEqual(
      suffix === "" ? [] : ["contradiction"],
    );
  }),
);
