/**
 * What the model picker does with a machine's models, as properties: a profile
 * a pick makes reads back as the model and variant picked, a model with
 * variants is switched to one it has, the button names a listed model and
 * says an unlisted value as written, and every model is one row.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MachineId } from "@upkeep/api/ids";
import type { ModelInfo } from "@upkeep/api/sessions/Schema";
import { expect } from "bun:test";
import {
  askOrder,
  keyOf,
  labelOf,
  optionsOf,
  parseProfile,
  partsOf,
  profileFor,
  unlisted,
  variantFor,
} from "./pick.ts";

const word = gen.stringOf(gen.constantFrom(..."abcXYZ019-_.".split("")), {
  minLength: 1,
  maxLength: 6,
});

const variants = gen.constantFrom<ReadonlyArray<string>>(
  [],
  ["low", "high"],
  ["low", "medium", "high"],
);

const model = gen
  .tuple(
    word,
    word,
    variants,
    gen.constantFrom("low", "high", "gone", null),
    gen.constantFrom(true, false),
  )
  .map(([providerID, id, offered, last, favorite]): ModelInfo => ({
    providerID,
    providerName: providerID.toUpperCase(),
    id,
    name: `Name ${id}`,
    variants: offered,
    favorite,
    recent: false,
    preferredVariant: last !== null && offered.includes(last) ? last : null,
  }));

const current = gen.constantFrom(
  undefined,
  { providerID: "x", id: "y" },
  { providerID: "x", id: "y", variant: "low" },
  { providerID: "x", id: "y", variant: "other" },
);

propTest(
  "a pick reads back as the model it picked, with a variant it has",
  property(gen.tuple(model, current), ([picked, was], cx) => {
    const profile = profileFor(picked, was);
    const read = parseProfile(profile);

    cx.collect(read?.variant === undefined ? "no-variant" : "variant");

    expect(read).toBeDefined();
    expect(read === undefined ? "" : keyOf(read)).toBe(keyOf(picked));

    if (read?.variant !== undefined)
      expect(picked.variants).toContain(read.variant);

    expect(read?.variant).toBe(variantFor(picked, was));
  }),
);

propTest(
  "a variant chosen is the one saved, and a model with none saves none",
  property(model, (picked) => {
    for (const variant of picked.variants)
      expect(
        parseProfile(profileFor(picked, undefined, variant))?.variant,
      ).toBe(variant);

    if (picked.variants.length === 0)
      expect(
        String(
          profileFor(picked, { providerID: "x", id: "y", variant: "low" }),
        ),
      ).toBe(keyOf(picked));
  }),
);

propTest(
  "the button names a listed model and says anything else as written",
  property(
    gen.tuple(model, gen.array(model, { maxLength: 4 })),
    ([picked, rest]) => {
      const list = [picked, ...rest];
      const profile = profileFor(picked, undefined);

      expect(labelOf(profile, list, "Model")).toContain(picked.name);

      const parts = partsOf(profile, list, "Model");
      const always = partsOf(profile, list, "Model", "always");

      const shared = list.some(
        (each) => each.name === picked.name && keyOf(each) !== keyOf(picked),
      );

      expect(parts.name).toBe(picked.name);
      expect(parts.variant).toBe(parseProfile(profile)?.variant);
      expect(parts.provider).toBe(shared ? picked.providerName : undefined);
      expect(always.provider).toBe(picked.providerName);

      expect(labelOf(profile, list, "Model")).toBe(
        [parts.name, parts.variant, parts.provider]
          .filter((part) => part !== undefined)
          .join(" · "),
      );

      expect(labelOf(profile, list, "Model", "always")).toBe(
        [picked.name, parts.variant, picked.providerName]
          .filter((part) => part !== undefined)
          .join(" · "),
      );

      expect(unlisted(profile, list)).toBe(false);
      expect(labelOf("nope/none#x", list, "Model")).toBe("nope/none#x");
      expect(unlisted("nope/none#x", list)).toBe(true);
      expect(labelOf("", list, "Model")).toBe("Model");
      expect(labelOf(profile, undefined, "Model")).toBe(profile);
      expect(unlisted(profile, undefined)).toBe(false);
    },
  ),
);

propTest(
  "every model is one row, by provider and model, in the order given",
  property(gen.array(model, { maxLength: 6 }), (list) => {
    expect(optionsOf(list).map((row) => row.value)).toEqual(list.map(keyOf));
  }),
);

const machine = gen
  .tuple(
    gen.constantFrom("alpha", "arch-station", "nas", "omarchy-xps", "zed"),
    gen.constantFrom(true, false),
    gen.constantFrom(true, false),
  )
  .map(([id, connected, herdrHome]) => ({
    id: MachineId.make(id),
    connected,
    placement: { herdrHome },
  }));

propTest(
  "the machines asked are the connected ones, Station first, then one with a Herdr home",
  property(gen.array(machine, { maxLength: 6 }), (list) => {
    const asked = askOrder(list);

    expect(asked.every((each) => each.connected)).toBe(true);
    expect(asked).toHaveLength(list.filter((each) => each.connected).length);

    const first = asked[0];

    if (first !== undefined && asked.some((each) => /station/.test(each.id)))
      expect(first.id).toContain("station");

    if (
      asked.every((each) => !/station/.test(each.id)) &&
      asked.some((each) => each.placement.herdrHome)
    )
      expect(first?.placement.herdrHome).toBe(true);
  }),
);
