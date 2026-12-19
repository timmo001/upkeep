/**
 * Reading `skill-maintenance consumers`' text, which has no JSON mode: the
 * lines it really prints (as in the skills repository's Consumers command),
 * and a refusal of any line it doesn't know, so a changed format fails the
 * step instead of being half read.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Result } from "effect";
import { parseFailures, parseReport, verdictOf } from "./consumers.ts";

const dry = [
  "owner/one: up to date (3 skills)",
  "owner/two: would push to main",
  " M .agents/skills/a/SKILL.md",
  "?? .agents/skills/b/SKILL.md",
  "Added: b",
  "Updated: a",
  "Skipped, edited in the repository: c",
  "owner/three: pushed to dev (2 skills)",
  "[RESULT] Synced 1 of 3 consumers",
].join("\n");

test("each consumer's line, its details and the result line are read", () => {
  const report = parseReport(dry);

  expect(Result.isSuccess(report)).toBe(true);

  if (!Result.isSuccess(report)) return;

  expect(report.success.result).toBe("Synced 1 of 3 consumers");
  expect(
    report.success.consumers.map((each) => [
      each.repo,
      each.outcome,
      each.branch,
    ]),
  ).toEqual([
    ["owner/one", "up to date", undefined],
    ["owner/two", "would push", "main"],
    ["owner/three", "pushed", "dev"],
  ]);
  expect(report.success.consumers[1]?.details).toEqual([
    " M .agents/skills/a/SKILL.md",
    "?? .agents/skills/b/SKILL.md",
    "Added: b",
    "Updated: a",
    "Skipped, edited in the repository: c",
  ]);
  expect(report.success.consumers[0]?.details).toEqual([]);
});

test("a status line whose leading space was trimmed is still a detail", () => {
  const report = parseReport(
    [
      "owner/one: would push to main",
      "M .agents/skills/a/SKILL.md",
      "D .agents/skills/b/SKILL.md",
      "[RESULT] Synced 0 of 1 consumers",
    ].join("\n"),
  );

  expect(Result.isSuccess(report)).toBe(true);

  if (!Result.isSuccess(report)) return;

  expect(report.success.consumers[0]?.details).toEqual([
    "M .agents/skills/a/SKILL.md",
    "D .agents/skills/b/SKILL.md",
  ]);
});

test("a line it doesn't know fails the report, naming it", () => {
  const unknown = parseReport("owner/one: exploded");

  expect(Result.isFailure(unknown)).toBe(true);

  if (Result.isFailure(unknown))
    expect(unknown.failure).toContain("owner/one: exploded");

  expect(Result.isFailure(parseReport("hello there"))).toBe(true);

  // Details only follow a consumer that would push
  expect(
    Result.isFailure(parseReport("owner/one: up to date (1)\nAdded: b")),
  ).toBe(true);
  expect(Result.isFailure(parseReport("Added: b"))).toBe(true);
});

test("an empty report has no consumers and no result", () => {
  expect(parseReport("")).toEqual(
    Result.succeed({ consumers: [], result: undefined }),
  );
});

test("failures are the failed lines of stderr, other lines being noise", () => {
  expect(
    parseFailures(
      "warning: something\nowner/bad: failed: push rejected\n\nowner/worse: failed: no access",
    ),
  ).toEqual([
    { repo: "owner/bad", reason: "push rejected" },
    { repo: "owner/worse", reason: "no access" },
  ]);
  expect(parseFailures("")).toEqual([]);
});

test("a sync that crashed after printing a consumer didn't succeed", () => {
  expect(verdictOf({ exitCode: 0, failures: 0, reported: 2 })).toBe("synced");
  expect(verdictOf({ exitCode: 1, failures: 0, reported: 1 })).toBe("crashed");
  expect(verdictOf({ exitCode: 1, failures: 0, reported: 0 })).toBe("crashed");
  expect(verdictOf({ exitCode: 1, failures: 1, reported: 0 })).toBe(
    "all failed",
  );
  expect(verdictOf({ exitCode: 1, failures: 1, reported: 2 })).toBe("synced");
});

const consumer = gen.record({
  outcome: gen.constantFrom("up to date", "would push", "pushed"),
  details: gen.int({ min: 0, max: 3 }),
});

propTest(
  "every consumer printed is read once, in order, with its branch",
  property(gen.array(consumer, { maxLength: 6 }), (consumers) => {
    const text = consumers.flatMap((each, index) => {
      const repo = `owner/r${index}`;

      switch (each.outcome) {
        case "up to date":
          return [`${repo}: up to date (1 skills)`];
        case "pushed":
          return [`${repo}: pushed to main (1 skills)`];
        default:
          return [
            `${repo}: would push to main`,
            ...Array.from(
              { length: each.details },
              (_, line) => `Added: s${line}`,
            ),
          ];
      }
    });

    const report = parseReport([...text, "[RESULT] done"].join("\n"));

    expect(Result.isSuccess(report)).toBe(true);

    if (!Result.isSuccess(report)) return;

    expect(report.success.consumers.map((each) => each.outcome)).toEqual(
      consumers.map((each) => each.outcome),
    );

    consumers.forEach((each, index) => {
      const read = report.success.consumers[index];

      expect(read?.repo).toBe(`owner/r${index}`);
      expect(read?.branch).toBe(
        each.outcome === "up to date" ? undefined : "main",
      );
      expect(read?.details).toHaveLength(
        each.outcome === "would push" ? each.details : 0,
      );
    });
  }),
);
