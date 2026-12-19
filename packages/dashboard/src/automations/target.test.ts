/**
 * What a by-hand run is about, as property tests: any number is a pull
 * request however it's written, a range is a range, anything else that isn't
 * empty is a branch, and nothing is no binding.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { targetBindings } from "./target.ts";

propTest(
  "a number, with or without a hash, or a pull request address is a pull request",
  property(gen.int({ min: 1, max: 99_999 }), (n) => {
    expect(targetBindings(String(n))).toEqual({ pr: n });
    expect(targetBindings(`#${n}`)).toEqual({ pr: n });
    expect(
      targetBindings(` https://github.com/timmo001/upkeep/pull/${n} `),
    ).toEqual({ pr: n });
    expect(
      targetBindings(`https://github.com/timmo001/upkeep/pull/${n}/files`),
    ).toEqual({ pr: n });
  }),
);

propTest(
  "a range keeps its text",
  property(
    gen.int({ min: 0, max: 99 }),
    gen.int({ min: 0, max: 99 }),
    (a, b) => {
      expect(targetBindings(`v${a}..v${b}`)).toEqual({
        payload: { range: `v${a}..v${b}` },
      });
    },
  ),
);

propTest(
  "a word is a branch",
  property(gen.int({ min: 0, max: 99 }), (n) => {
    expect(targetBindings(`fix/thing-${n}`)).toEqual({
      branch: `fix/thing-${n}`,
    });
  }),
);

test("nothing is no binding", () => {
  expect(targetBindings("")).toBeUndefined();
  expect(targetBindings("   ")).toBeUndefined();
});
