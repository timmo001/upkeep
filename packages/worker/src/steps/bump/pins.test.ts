/**
 * Pin editing: examples from `pre-rebuild`, and as properties that an edit
 * keeps a pin's style (a range or exact), touches only its own dependency and
 * never lowers a pin that is already newer.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  appliesTo,
  behind,
  currentVersions,
  describe,
  Edit,
  pinnedTags,
  rewrite,
} from "./pins.ts";

const sha = "a".repeat(40);
const old = "b".repeat(40);

test("a dependency keeps its range and moves to the release", () => {
  const text = `{ "dependencies": { "@acme/ui": "^1.2.0", "other": "^1.2.0" } }`;

  expect(
    rewrite(Edit.Dependency({ name: "@acme/ui", version: "1.3.0" }), text),
  ).toBe(`{ "dependencies": { "@acme/ui": "^1.3.0", "other": "^1.2.0" } }`);
});

test("workspace, path and git specs aren't versions, so they stay", () => {
  const text = `{ "a": "workspace:*", "b": "file:../b", "c": "github:o/c" }`;

  for (const name of ["a", "b", "c"])
    expect(rewrite(Edit.Dependency({ name, version: "9.0.0" }), text)).toBe(
      text,
    );
});

test("a workflow pin moves to the release's commit with its tag", () => {
  const text = `uses: acme/shared/.github/workflows/ci.yml@${old} # v1.0.0\nuses: other/shared/.github/workflows/ci.yml@${old} # v1.0.0`;

  expect(
    rewrite(Edit.Pins({ repo: "acme/shared", sha, tag: "v1.1.0" }), text),
  ).toBe(
    `uses: acme/shared/.github/workflows/ci.yml@${sha} # v1.1.0\nuses: other/shared/.github/workflows/ci.yml@${old} # v1.0.0`,
  );
});

test("what a file pins is read back, and what an edit applies to", () => {
  expect(currentVersions("a", `{ "a": "~1.2.3", "b": "1.0.0" }`)).toEqual([
    "1.2.3",
  ]);
  expect(
    pinnedTags(
      "acme/shared",
      `uses: acme/shared/.github/actions/x@${old} # v1.0.0`,
    ),
  ).toEqual(["v1.0.0"]);

  const pins = Edit.Pins({ repo: "acme/shared", sha, tag: "v1" });

  expect(appliesTo(pins, ".github/workflows/ci.yml")).toBe(true);
  expect(appliesTo(pins, "package.json")).toBe(false);

  const dependency = Edit.Dependency({ name: "a", version: "1.0.0" });

  expect(appliesTo(dependency, "apps/web/package.json")).toBe(true);
  expect(appliesTo(dependency, "node_modules/a/package.json")).toBe(false);
  expect(describe(dependency)).toBe("a to 1.0.0");
  expect(describe(pins)).toBe("acme/shared to v1");
});

const part = gen.int({ min: 0, max: 30 });

const version = gen
  .tuple(part, part, part)
  .map(([major, minor, patch]) => `${major}.${minor}.${patch}`);

const prefix = gen.constantFrom("", "^", "~");

propTest(
  "an edit keeps a pin's style and touches only its own dependency",
  property(prefix, version, version, (range, current, target) => {
    const text = `{\n  "dependencies": {\n    "mine": "${range}${current}",\n    "mine-too": "${range}${current}",\n    "other": "${range}${current}"\n  }\n}\n`;

    const edited = rewrite(
      Edit.Dependency({ name: "mine", version: target }),
      text,
    );

    const wanted = behind(current, target) ? target : current;

    expect(edited).toBe(
      text.replace(
        `"mine": "${range}${current}"`,
        `"mine": "${range}${wanted}"`,
      ),
    );
    expect(currentVersions("mine-too", edited)).toEqual([current]);
    expect(currentVersions("other", edited)).toEqual([current]);
  }),
);

propTest(
  "a dependency already at or past the release is never lowered, and editing twice changes nothing more",
  property(prefix, version, version, (range, current, target) => {
    const edit = Edit.Dependency({ name: "mine", version: target });
    const text = `{ "mine": "${range}${current}" }`;
    const once = rewrite(edit, text);

    expect(rewrite(edit, once)).toBe(once);

    expect(currentVersions("mine", once)).toEqual([
      behind(current, target) ? target : current,
    ]);

    if (!behind(current, target)) expect(once).toBe(text);
  }),
);

propTest(
  "a workflow pin never goes back to an older release",
  property(version, version, (pinned, release) => {
    const edit = Edit.Pins({ repo: "acme/shared", sha, tag: `v${release}` });
    const text = `uses: acme/shared/.github/workflows/ci.yml@${old} # v${pinned}\n`;
    const edited = rewrite(edit, text);

    expect(edited).toBe(
      behind(`v${pinned}`, `v${release}`)
        ? `uses: acme/shared/.github/workflows/ci.yml@${sha} # v${release}\n`
        : text,
    );
  }),
);

test("a compound range, an x-range or a comparator names more than one version, so it is never rewritten", () => {
  const specs = [
    "^1.2.3 || ^2.0.0",
    ">=1.2.3 <3",
    "2.x",
    "1.*",
    "1.2.x",
    "~1.2",
    "^1",
    "1.2.3 - 1.9.0",
    ">=1.0.0",
    "latest",
  ];

  for (const spec of specs) {
    const text = `{ "dependencies": { "mine": "${spec}" } }`;
    const edit = Edit.Dependency({ name: "mine", version: "1.5.0" });

    expect(rewrite(edit, text)).toBe(text);
    expect(currentVersions("mine", text)).toEqual([]);
  }
});

test("a prerelease or build version is a single version and moves", () => {
  const edit = Edit.Dependency({ name: "mine", version: "1.5.0" });

  expect(rewrite(edit, `{ "mine": "^1.2.3-beta.1" }`)).toBe(
    `{ "mine": "^1.5.0" }`,
  );
  expect(rewrite(edit, `{ "mine": "1.2.3+build.5" }`)).toBe(
    `{ "mine": "1.5.0" }`,
  );
});

test("a target that isn't a version is never moved to, whatever the pin", () => {
  expect(behind("1.2.3", "latest")).toBe(false);
  expect(behind("v1", "not-a-version")).toBe(false);

  const text = `{ "mine": "1.2.3" }`;

  expect(
    rewrite(Edit.Dependency({ name: "mine", version: "latest" }), text),
  ).toBe(text);

  const pinned = `uses: acme/shared/.github/workflows/ci.yml@${old} # v1.0.0\n`;

  expect(
    rewrite(Edit.Pins({ repo: "acme/shared", sha, tag: "next" }), pinned),
  ).toBe(pinned);
});

propTest(
  "a range is only ever rewritten when the file names one exact version",
  property(
    prefix,
    version,
    version,
    version,
    (range, first, second, target) => {
      const text = `{ "mine": "${range}${first} || ${range}${second}" }`;

      expect(
        rewrite(Edit.Dependency({ name: "mine", version: target }), text),
      ).toBe(text);
    },
  ),
);

test("a root GitHub Action is pinned by `owner/action@sha`, and moves like a workflow does", () => {
  const edit = Edit.Pins({ repo: "acme/action", sha, tag: "v1.1.0" });

  const text = [
    `uses: acme/action@${old} # v1.0.0`,
    `uses: acme/action/.github/workflows/ci.yml@${old} # v1.0.0`,
    `uses: acme/action-extra@${old} # v1.0.0`,
    `uses: xacme/action@${old} # v1.0.0`,
    `uses: acme/action@v1`,
    "",
  ].join("\n");

  expect(rewrite(edit, text)).toBe(
    [
      `uses: acme/action@${sha} # v1.1.0`,
      `uses: acme/action/.github/workflows/ci.yml@${sha} # v1.1.0`,
      `uses: acme/action-extra@${old} # v1.0.0`,
      `uses: xacme/action@${old} # v1.0.0`,
      `uses: acme/action@v1`,
      "",
    ].join("\n"),
  );
  expect(pinnedTags("acme/action", text)).toEqual(["v1.0.0", "v1.0.0"]);
});

test("a root action pinned at a newer release is left where it is", () => {
  const text = `uses: acme/action@${old} # v2.0.0\n`;

  expect(
    rewrite(Edit.Pins({ repo: "acme/action", sha, tag: "v1.1.0" }), text),
  ).toBe(text);
});
