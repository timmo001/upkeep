/**
 * Ranking a machine's models for the picker, as properties: what's offered
 * is exactly the enabled, current models, each once; favourites come before
 * recents, and those before the rest; the rest follow provider order; and a
 * preferred variant is only ever one the model has.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { ModelEntry } from "@upkeep/opencode-client/Schema";
import { expect } from "bun:test";
import { providerName, rankModels } from "./models.ts";

const scenario = gen.array(
  gen.record({
    provider: gen.constantFrom(
      "anthropic",
      "github-copilot",
      "zed",
      "local-ai",
    ),
    enabled: gen.constantFrom(true, true, true, false, undefined),
    status: gen.constantFrom("active", "active", "deprecated", undefined),
    variants: gen.constantFrom<ReadonlyArray<string>>(
      [],
      ["low", "high"],
      ["low", "high", "max"],
    ),
    favorite: gen.constantFrom(true, false, false),
    recent: gen.constantFrom(true, false),
    last: gen.constantFrom("low", "high", "gone", undefined),
  }),
  { maxLength: 14 },
);

const build = (
  rows: ReadonlyArray<{
    provider: string;
    enabled: boolean | undefined;
    status: string | undefined;
    variants: ReadonlyArray<string>;
    favorite: boolean;
    recent: boolean;
    last: string | undefined;
  }>,
) => {
  const entries: ReadonlyArray<ModelEntry> = rows.map((row, index) => ({
    providerID: row.provider,
    modelID: `m${index}`,
    name: `Model ${index}`,
    ...(row.enabled !== undefined && { enabled: row.enabled }),
    ...(row.status !== undefined && { status: row.status }),
    variants: row.variants.map((id) => ({ id })),
  }));

  const keyed = rows.map((row, index) => ({
    providerID: row.provider,
    modelID: `m${index}`,
    row,
  }));

  return {
    entries,
    state: {
      favorite: keyed.filter(({ row }) => row.favorite).toReversed(),
      recent: keyed.filter(({ row }) => row.recent),
      variant: Object.fromEntries(
        keyed.flatMap(({ providerID, modelID, row }) =>
          row.last === undefined
            ? []
            : [[`${providerID}/${modelID}`, row.last] as const],
        ),
      ),
    },
  };
};

propTest(
  "the list holds each enabled, current model once, and nothing else",
  property(scenario, (rows, cx) => {
    const { entries, state } = build(rows);
    const ranked = rankModels(entries, new Map(), state);

    const expected = entries
      .filter(
        (entry) => entry.enabled !== false && entry.status !== "deprecated",
      )
      .map((entry) => entry.modelID)
      .toSorted();

    cx.collect(ranked.length === 0 ? "empty" : "some");

    expect(ranked.map((each) => each.id).toSorted()).toEqual(expected);
  }),
);

propTest(
  "favourites come first in their saved order, then recents, then the rest by provider",
  property(scenario, (rows) => {
    const { entries, state } = build(rows);
    const ranked = rankModels(entries, new Map(), state);

    const bucket = (each: (typeof ranked)[number]) =>
      each.favorite ? 0 : each.recent ? 1 : 2;

    const buckets = ranked.map(bucket);

    expect(buckets).toEqual(buckets.toSorted((a, b) => a - b));
    expect(ranked.every((each) => !(each.favorite && each.recent))).toBe(true);

    const starred = ranked
      .filter((each) => each.favorite)
      .map((each) => each.id);

    const saved = state.favorite
      .map((each) => each.modelID)
      .filter((id) => starred.includes(id));

    expect(starred).toEqual(saved);

    const rest = ranked.filter((each) => bucket(each) === 2);

    expect(rest.map((each) => each.providerName)).toEqual(
      rest
        .map((each) => each.providerName)
        .toSorted((a, b) =>
          a.localeCompare(b, undefined, { sensitivity: "base" }),
        ),
    );
  }),
);

propTest(
  "a preferred variant is only one the model has",
  property(scenario, (rows, cx) => {
    const { entries, state } = build(rows);

    for (const each of rankModels(entries, new Map(), state)) {
      cx.collect(each.preferredVariant === null ? "none" : "preferred");

      if (each.preferredVariant !== null)
        expect(each.variants).toContain(each.preferredVariant);
    }
  }),
);

propTest(
  "a provider is named by OpenCode, else a known name, else its id in words",
  property(
    gen.tuple(
      gen.constantFrom("github-copilot", "local_ai", "zed", "anthropic"),
      gen.constantFrom("Given Name", "  ", undefined),
    ),
    ([id, given]) => {
      const named = providerName(
        id,
        new Map(given === undefined ? [] : [[id, given]]),
      );

      expect(named).not.toBe("");
      expect(named).not.toContain("-");
      expect(named).not.toContain("_");

      if (given !== undefined && given.trim() !== "") expect(named).toBe(given);
    },
  ),
);
