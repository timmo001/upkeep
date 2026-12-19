/**
 * Reading `git push --porcelain` as properties: each kind of ref line maps
 * to its result, lines of no kind it knows are ignored, and a failed atomic
 * push is blamed on the ref with a reason of its own.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { failureOf, parse, type Reason, reasonOf } from "./porcelain.ts";

type Expected = "ok" | Reason | "atomic";

const kinds: ReadonlyArray<{
  readonly flag: string;
  readonly summary: string;
  readonly expected: Expected;
}> = [
  { flag: " ", summary: "0a1b2c3..4d5e6f7", expected: "ok" },
  { flag: "*", summary: "[new branch]", expected: "ok" },
  { flag: "+", summary: "0a1b2c3...4d5e6f7 (forced update)", expected: "ok" },
  { flag: "=", summary: "[up to date]", expected: "ok" },
  { flag: "-", summary: "[deleted]", expected: "ok" },
  { flag: "!", summary: "[rejected] (stale info)", expected: "moved" },
  { flag: "!", summary: "[rejected] (non-fast-forward)", expected: "moved" },
  { flag: "!", summary: "[rejected] (fetch first)", expected: "moved" },
  { flag: "!", summary: "[rejected] (already exists)", expected: "moved" },
  {
    flag: "!",
    summary: "[remote rejected] (protected branch hook declined)",
    expected: "protected",
  },
  {
    flag: "!",
    summary: "[remote rejected] (GH013: Repository rule violations found)",
    expected: "protected",
  },
  {
    flag: "!",
    summary: "[remote rejected] (permission denied)",
    expected: "denied",
  },
  {
    flag: "!",
    summary: "[rejected] (The requested URL returned error: 403)",
    expected: "denied",
  },
  {
    flag: "!",
    summary: "[rejected] (The requested URL returned error: 401)",
    expected: "denied",
  },
  { flag: "!", summary: "[rejected] (atomic push failed)", expected: "atomic" },
  { flag: "!", summary: "[remote rejected] (unpack error)", expected: "other" },
];

const blame = (each: (typeof kinds)[number]): Reason | undefined =>
  each.expected === "ok" || each.expected === "atomic"
    ? undefined
    : each.expected;

const noise = gen.constantFrom(
  "To file:///tmp/origins/o/r.git",
  "Done",
  "",
  "remote: Resolving deltas: 100% (1/1), done.",
  "error: failed to push some refs to 'file:///tmp/x.git'",
  "hint: Updates were rejected",
  "x\ty\tz",
  "?\tHEAD:refs/heads/q\t[strange]\textra",
);

const branch = gen.stringOf(gen.constantFrom(..."abcdef01-/_".split("")), {
  minLength: 1,
  maxLength: 8,
});

const entry = gen.record({
  kind: gen.constantFrom(...kinds),
  branch,
  before: gen.array(noise, { maxLength: 2 }),
});

const lineOf = (each: (typeof kinds)[number], name: string, source = "HEAD") =>
  `${each.flag}\t${source}:refs/heads/${name}\t${each.summary}`;

propTest(
  "each ref line maps to its result, in order, and other lines are ignored",
  property(
    gen.array(entry, { maxLength: 5 }),
    gen.array(noise, { maxLength: 2 }),
    (entries, tail, cx) => {
      cx.collect(entries.length === 0 ? "none" : "refs");

      const output = [
        ...entries.flatMap((each) => [
          ...each.before,
          lineOf(each.kind, each.branch),
        ]),
        ...tail,
      ].join("\n");

      const parsed = parse(output);

      expect(parsed).toHaveLength(entries.length);

      for (const [index, each] of entries.entries()) {
        const result = parsed[index];

        expect(result?.ref).toBe(`refs/heads/${each.branch}`);

        if (each.kind.expected === "ok") expect(result?.ok).toBe(true);
        else {
          expect(result?.ok).toBe(false);
          expect(result && !result.ok ? result.reason : undefined).toBe(
            each.kind.expected,
          );
        }
      }
    },
  ),
);

propTest(
  "a failed push is blamed on the first ref with a reason of its own",
  property(
    gen.array(gen.constantFrom(...kinds), { minLength: 1, maxLength: 5 }),
    (selected) => {
      const output = selected
        .map((each, index) => lineOf(each, `b${index}`))
        .join("\n");

      const failure = failureOf(parse(output), "");

      const first = selected
        .map(blame)
        .find((expected) => expected !== undefined);

      expect(failure.reason).toBe(first ?? "other");
    },
  ),
);

const texts: ReadonlyArray<readonly [string, Reason]> = [
  [
    "fatal: unable to access 'x': The requested URL returned error: 403",
    "denied",
  ],
  [
    "remote: Invalid username or token. Authentication failed for 'x'",
    "denied",
  ],
  ["remote: error: GH006: Protected branch update failed", "protected"],
  ["! [rejected] main -> main (fetch first)", "moved"],
  ["fatal: something else entirely", "other"],
];

propTest(
  "text with no ref lines is read for what it says",
  property(gen.constantFrom(...texts), ([text, expected]) => {
    expect(failureOf([], text).reason).toBe(expected);
    expect(reasonOf(text)).toBe(expected);
  }),
);
