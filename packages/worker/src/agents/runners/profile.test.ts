/**
 * Splitting a profile for OpenCode and joining it back, as properties: any
 * valid profile splits into the provider, model and variant OpenCode takes and
 * joins back to itself.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Profile } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";
import { expect } from "bun:test";
import { join, split } from "./profile.ts";

const word = gen.stringOf(gen.constantFrom(..."abcXYZ019-_.".split("")), {
  minLength: 1,
  maxLength: 8,
});

const provider = word;

const model = gen
  .tuple(word, gen.option(word))
  .map(([first, second]) => (second === null ? first : `${first}/${second}`));

const profile = gen
  .tuple(provider, model, gen.option(word))
  .map(([one, two, three]) =>
    Schema.decodeUnknownSync(Profile)(
      `${one}/${two}${three === null ? "" : `#${three}`}`,
    ),
  );

propTest(
  "any profile splits and joins back to itself",
  property(profile, (value, cx) => {
    const parts = split(value);

    cx.collect(parts.variant === undefined ? "no-variant" : "variant");

    expect(join(parts)).toBe(value);
  }),
);

propTest(
  "the provider holds no slash, so a model with slashes keeps them",
  property(profile, (value) => {
    const parts = split(value);

    expect(parts.providerID).not.toContain("/");
    expect(parts.providerID).not.toContain("#");
    expect(parts.modelID).not.toContain("#");
    expect(`${parts.providerID}/${parts.modelID}`).toBe(
      value.split("#")[0] ?? "",
    );
  }),
);
