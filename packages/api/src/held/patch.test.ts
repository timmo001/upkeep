/**
 * Properties of the review patch cap: whatever Held stores never passes the
 * limit, and a patch that fits, with no binary file in it, is stored as it
 * came.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { capPatch } from "./patch.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";

const fileGen = gen.record({
  name: gen.int({ min: 0, max: 20 }),
  body: gen.string({ maxLength: 60 }),
  binary: gen.bool(0.2),
});

const patchGen = gen.array(
  gen.record({
    subject: gen.string({ maxLength: 20 }),
    files: gen.array(fileGen, { maxLength: 5 }),
  }),
  { maxLength: 4 },
);

const render = (
  commits: ReadonlyArray<{
    subject: string;
    files: ReadonlyArray<{ name: number; body: string; binary: boolean }>;
  }>,
) =>
  commits
    .map(
      (commit) =>
        `From ${sha} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x${commit.subject.replaceAll("\n", " ")}\n\n` +
        commit.files
          .map(
            (file) =>
              `diff --git a/f${file.name} b/f${file.name}\n` +
              (file.binary
                ? "GIT binary patch\nliteral 0\n"
                : `+${file.body.replaceAll("\n", "\n+")}\n`),
          )
          .join(""),
    )
    .join("");

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

propTest(
  "the stored patch never passes the limit, and is partial when it was cut",
  property(
    gen.record({ commits: patchGen, limit: gen.int({ min: 0, max: 400 }) }),
    ({ commits, limit }) => {
      const whole = render(commits);
      const capped = capPatch(whole, limit);

      expect(bytesOf(capped.patch)).toBeLessThanOrEqual(limit);

      if (capped.patch !== whole) expect(capped.partial).toBe(true);
    },
  ),
);

propTest(
  "a patch with no binary file that fits the limit is kept whole",
  property(
    gen.array(
      gen.record({
        subject: gen.string({ maxLength: 20 }),
        files: gen.array(
          gen.record({
            name: gen.int({ min: 0, max: 20 }),
            body: gen.string({ maxLength: 60 }),
            binary: gen.constant(false),
          }),
          { maxLength: 5 },
        ),
      }),
      { maxLength: 4 },
    ),
    (commits) => {
      const whole = render(commits);

      expect(capPatch(whole, bytesOf(whole))).toEqual({
        patch: whole,
        partial: false,
      });
    },
  ),
);
