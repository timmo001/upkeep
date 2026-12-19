/**
 * Which release is the newest, and what `tooling.yml` may say: the cases
 * lifted from the old drift job as named examples, and properties for the two
 * rules that have to hold for any input: the newest tag is the maximum
 * whatever the order, and recording a review changes that one line and
 * nothing else.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Result } from "effect";
import { isNewer, newestTag } from "./versions.ts";
import { decode, recordReviewed } from "./tooling.ts";

const failureOf = (text: string) => {
  const decoded = decode(text);

  return Result.isFailure(decoded) ? decoded.failure.message : undefined;
};

const source = (name: string, link: string) =>
  [
    `  - name: ${name}`,
    "    links:",
    `      - ${link}`,
    "    look:",
    "      - Anything new",
  ].join("\n");

test("the newest tag is the highest stable version matching the pattern", () => {
  const tags = [
    "effect@4.0.9",
    "effect@4.0.10",
    "effect@4.1.0-beta.1",
    "@effect/platform-node@4.2.0",
    "effect@3.19.4",
  ];

  expect(newestTag(tags, "^effect@")).toBe("effect@4.0.10");
  expect(newestTag(tags, "^nothing@")).toBeUndefined();
  expect(newestTag(tags, "(")).toBeUndefined();
});

test("prereleases count when included, and give way to their stable version", () => {
  const tags = ["v4.0.6", "v4.5.0-rc1", "v4.5.0-rc2", "v4.0.5"];

  expect(newestTag(tags, "", true)).toBe("v4.5.0-rc2");
  expect(newestTag(tags, "")).toBe("v4.0.6");
  expect(newestTag([...tags, "v4.5.0"], "", true)).toBe("v4.5.0");
  expect(newestTag(["v1.0.0-rc9", "v1.0.0-rc10"], "", true)).toBe(
    "v1.0.0-rc10",
  );
});

test("two-part versions count, such as Home Assistant frontend's", () => {
  expect(newestTag(["20260930.5", "20261104.0", "20250101.12"], "")).toBe(
    "20261104.0",
  );
  expect(newestTag(["v1.2", "v1.2.1", "v1.10"], "")).toBe("v1.10");
});

test("a release taken back is never newer, and an unreadable tag counts when it differs", () => {
  expect(isNewer("v1.2.0", "v1.3.0")).toBe(false);
  expect(isNewer("v1.3.0", "v1.3.0")).toBe(false);
  expect(isNewer("v1.3.1", "v1.3.0")).toBe(true);
  expect(isNewer("nightly-b", "nightly-a")).toBe(true);
  expect(isNewer("nightly-a", "nightly-a")).toBe(false);
});

test("a tooling.yml with only sources decodes with no tools", () => {
  const decoded = decode(
    [
      "sources:",
      "  - name: WCAG 2.2",
      "    links:",
      "      - https://www.w3.org/TR/WCAG22/",
      "    look:",
      "      - Success criteria the components miss",
    ].join("\n"),
  );

  expect(Result.isSuccess(decoded)).toBe(true);

  if (Result.isSuccess(decoded)) {
    expect(decoded.success.tools).toEqual([]);
    expect(decoded.success.sources.map((each) => each.name)).toEqual([
      "WCAG 2.2",
    ]);
  }
});

test("an empty file follows nothing", () => {
  const decoded = decode("");

  expect(Result.isSuccess(decoded)).toBe(true);
});

test("a source listed twice, with a link that isn't https, or a tool listed twice is refused", () => {
  expect(
    failureOf(
      [
        "sources:",
        source("Material 3", "https://m3.material.io"),
        source("material 3", "https://m3.material.io/foundations"),
      ].join("\n"),
    ),
  ).toContain("material 3 is listed more than once");

  expect(
    failureOf(["sources:", source("Docs", "http://example.com")].join("\n")),
  ).toContain("Docs has a link that isn't https");

  expect(
    failureOf(
      [
        "tools:",
        "  - repo: cli/cli",
        "    reviewed: v1",
        "  - repo: CLI/cli",
        "    reviewed: v2",
      ].join("\n"),
    ),
  ).toContain("is listed more than once");

  expect(
    failureOf(
      ["tools:", "  - repo: cli/cli", "    reviewed: v1", "    tags: ("].join(
        "\n",
      ),
    ),
  ).toContain("isn't a valid pattern");

  expect(failureOf("tools: [")).toContain("isn't valid YAML");
});

const file = `---
# Tool releases this repository is reviewed against
tools:
  - repo: cli/cli
    reviewed: v2.89.0
    update: mise run tooling:refresh
  - repo: herdrdev/herdr
    reviewed: "v0.9.2" # quoted on purpose
`;

test("recording a review moves one tool's tag and keeps the rest as written", () => {
  const updated = recordReviewed(file, "herdrdev/herdr", "v0.9.3");

  expect(updated).toContain("reviewed: v0.9.3");
  expect(updated).toContain("reviewed: v2.89.0");
  expect(updated).toContain("# Tool releases this repository");
  expect(recordReviewed(file, "missing/tool", "v9")).toBe(file);
});

test("a tag YAML would read as a number is quoted", () => {
  const updated = recordReviewed(file, "herdrdev/herdr", "20261028.0");

  expect(updated).toContain('reviewed: "20261028.0"');

  const decoded = decode(updated);

  expect(Result.isSuccess(decoded)).toBe(true);

  if (Result.isSuccess(decoded))
    expect(decoded.success.tools[1]?.reviewed).toBe("20261028.0");
});

const number = gen.int({ min: 0, max: 30 });

const stable = gen.tuple(number, number, number);

const tagOf = ([major, minor, patch]: readonly [number, number, number]) =>
  `v${major}.${minor}.${patch}`;

const order = ([a, b, c]: readonly [number, number, number]) =>
  a * 1_000_000 + b * 1_000 + c;

propTest(
  "the newest tag is the highest version, whatever the order they come in",
  property(
    gen.array(stable, { minLength: 1, maxLength: 12 }),
    gen.int({ min: 0, max: 11 }),
    (versions, turn) => {
      const best = versions.reduce((top, next) =>
        order(next) > order(top) ? next : top,
      );

      const rotated = [
        ...versions.slice(turn % versions.length),
        ...versions.slice(0, turn % versions.length),
      ];

      expect(newestTag(rotated.map(tagOf), "")).toBe(tagOf(best));
    },
  ),
);

propTest(
  "two releases are never each newer than the other",
  property(stable, stable, (a, b) => {
    expect(isNewer(tagOf(a), tagOf(b)) && isNewer(tagOf(b), tagOf(a))).toBe(
      false,
    );
    expect(isNewer(tagOf(a), tagOf(b))).toBe(order(a) > order(b));
  }),
);

const reviewedTag = gen.constantFrom(
  "v1.2.3",
  "1.2.3",
  "20261028.0",
  "v0.9",
  "2026.10",
  "true",
  "v1.0.0-rc.1",
);

propTest(
  "recording a review changes that tool's tag and no other line",
  property(reviewedTag, gen.bool(), (tag, second) => {
    const repo = second ? "herdrdev/herdr" : "cli/cli";
    const updated = recordReviewed(file, repo, tag);

    const decoded = decode(updated);

    expect(Result.isSuccess(decoded)).toBe(true);

    if (!Result.isSuccess(decoded)) return;

    const tools = decoded.success.tools;

    expect(tools.find((tool) => tool.repo === repo)?.reviewed).toBe(tag);
    expect(tools.find((tool) => tool.repo !== repo)?.reviewed).toBe(
      second ? "v2.89.0" : "v0.9.2",
    );
    expect(updated.split("\n")).toHaveLength(file.split("\n").length);
    expect(updated).toContain("# Tool releases this repository");
  }),
);
