/**
 * Property tests of release evidence: hashing is stable under reordering of
 * changes and of an object's keys, the highest impact is the maximum, and
 * docs- and tooling-only changes add up to nothing. Plus the lifted case that
 * the hashes match the ones `dot git releases` made.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { classify, settingsOf } from "./Policy.ts";
import { releaseFact } from "./Changes.ts";
import {
  atLeast,
  canonical,
  comparisonHash,
  evidenceId,
  highestImpact,
  impactOf,
} from "./evidence.ts";
import type { Impact } from "./Schema.ts";

const impacts: ReadonlyArray<Impact> = ["none", "patch", "minor", "major"];

const impact = gen.constantFrom(...impacts);

const finding = gen
  .array(impact, { maxLength: 8 })
  .map((all) =>
    all.map((each, at) => ({ id: `change-${at}`, automaticImpact: each })),
  );

const comparison = (
  findings: ReadonlyArray<{ id: string; automaticImpact: Impact }>,
) => ({
  repo: "timmo001/app",
  branch: "main",
  releaseCommit: "abc",
  policyId: "policy",
  findings,
});

test("evidence hashes match the ones dot made", () => {
  expect(evidenceId(["a", 1, null, { b: [true, "c"], a: 2 }])).toBe(
    "94058ea9d563fbbca1693e0f560b23171e1047e88e1886e52a0144eda9f94cdc",
  );
});

propTest(
  "a comparison's hash is the same in any order of its changes",
  property(finding, gen.int({ min: 0, max: 7 }), (findings, rotate) => {
    const shifted = [...findings.slice(rotate), ...findings.slice(0, rotate)];

    expect(comparisonHash(comparison(shifted))).toBe(
      comparisonHash(comparison(findings)),
    );
    expect(comparisonHash(comparison(findings.toReversed()))).toBe(
      comparisonHash(comparison(findings)),
    );
  }),
);

propTest(
  "a change that is quiet leaves the hash as it was, and one that matters moves it",
  property(finding, (findings, cx) => {
    const quiet = { id: "quiet-one", automaticImpact: "none" as const };
    const loud = { id: "loud-one", automaticImpact: "patch" as const };

    cx.collect(findings.length === 0 ? "empty" : "some");

    const base = comparisonHash(comparison(findings));

    expect(comparisonHash(comparison([...findings, quiet]))).toBe(base);
    expect(comparisonHash(comparison([...findings, loud]))).not.toBe(base);
  }),
);

propTest(
  "an object's hash doesn't depend on the order of its keys",
  property(
    gen.int({ min: 0, max: 99 }),
    gen.string({ maxLength: 6 }),
    (a, b) => {
      expect(evidenceId({ a, b, c: [a, b] })).toBe(
        evidenceId({ c: [a, b], b, a }),
      );
      expect(canonical({ z: 1, a: 2 })).toBe('{"a":2,"z":1}');
    },
  ),
);

propTest(
  "the highest impact is the maximum, and none for nothing",
  property(gen.array(impact, { maxLength: 8 }), (all) => {
    const highest = highestImpact(all);
    const top = Math.max(-1, ...all.map((each) => impacts.indexOf(each)));

    expect(highest).toBe(impacts[top] ?? "none");

    for (const each of all) expect(atLeast(highest, each)).toBe(true);

    expect(
      impactOf(
        comparison(
          all.map((each, id) => ({ id: String(id), automaticImpact: each })),
        ),
      ),
    ).toBe(highest);
  }),
);

const quietPaths = [
  "README.md",
  "docs/guide.md",
  "mise.toml",
  "tooling.yml",
  ".github/workflows/ci.yml",
  "AGENTS.md",
] as const;

propTest(
  "changes to docs and tooling alone add up to nothing",
  property(
    gen.array(gen.constantFrom(...quietPaths), { minLength: 1, maxLength: 5 }),
    (paths) => {
      const facts = paths.map((path) =>
        releaseFact({
          kind: "file",
          path,
          previousPath: null,
          changeType: "modified",
          before: "a",
          after: "b",
          dependency: null,
          role: null,
          submodule: null,
          subject: null,
          detail: `M ${path}`,
          complete: true,
        }),
      );

      const found = classify(facts, settingsOf(undefined));

      expect(highestImpact(found.map((each) => each.automaticImpact))).toBe(
        "none",
      );
    },
  ),
);
