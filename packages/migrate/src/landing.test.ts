/**
 * The landing against the parser Automations loads definitions with: every
 * file it emits parses, imported definitions land off, each machine gets its
 * own stage files (or only the ones it names), a file Automations would
 * refuse is a problem rather than a file, and a report it would refuse is
 * left for the export instead.
 */
import { describe, expect, test } from "bun:test";
import { parseDefinition } from "@upkeep/api/automations/definition";
import { MachineId, RepoSlug, WikiPath } from "@upkeep/api/ids";
import { Result } from "effect";
import { build } from "./landing.ts";

const machines = [
  {
    id: MachineId.make("machine-a"),
    packagesRepo: RepoSlug.make("owner/packages"),
    publishWorkflow: "Publish packages",
  },
  { id: MachineId.make("machine-b") },
];

const parsed = (file: { readonly path: string; readonly text: string }) =>
  parseDefinition({ path: WikiPath.make(file.path), text: file.text });

const automations = (landing: ReturnType<typeof build>) =>
  landing.files.filter((file) => file.path.startsWith("automations/"));

const empty = { reports: [], machines: [], extras: [] };

describe("the landing", () => {
  test("every automation file it emits parses", () => {
    const landing = build({ ...empty, machines });

    expect(landing.problems).toEqual([]);

    for (const file of automations(landing))
      expect(Result.isSuccess(parsed(file))).toBe(true);
  });

  test("lands the built-ins and suggestions once, and each machine's stages", () => {
    const alone = automations(build(empty));
    const two = automations(build({ ...empty, machines }));

    // 24 built-ins and 4 suggested ones, with no machine stages
    expect(alone).toHaveLength(28);

    // 10 stages for a machine with no packages repository, 11 for one with
    expect(two).toHaveLength(28 + 10 + 11);
    expect(new Set(two.map((file) => file.path)).size).toBe(two.length);
  });

  test("no placeholder is left in a file", () => {
    for (const file of automations(build({ ...empty, machines })))
      expect(file.text).not.toMatch(
        /<machine>|<packages-repo>|<publish-workflow>/,
      );
  });

  test("the suggested definitions land off", () => {
    const suggested = automations(build(empty)).flatMap((file) => {
      const result = parsed(file);

      return Result.isSuccess(result) && result.success.source === "suggested"
        ? [result.success]
        : [];
    });

    expect(suggested).toHaveLength(4);
    expect(suggested.every((each) => !each.enabled)).toBe(true);
  });

  test("a report lands as a switched-off definition named for it", () => {
    const landing = build({
      ...empty,
      reports: [
        {
          id: "Weekly Digest",
          body: JSON.stringify({
            title: "Weekly digest",
            schedule: "0 9 * * 1",
            prompt: "Summarise the week.",
          }),
        },
      ],
    });

    const file = automations(landing).find(
      (each) => each.path === "automations/report-weekly-digest.md",
    );

    expect(landing.reports.has("Weekly Digest")).toBe(true);
    expect(file).toBeDefined();

    const result = file === undefined ? undefined : parsed(file);

    expect(result !== undefined && Result.isSuccess(result)).toBe(true);

    if (result !== undefined && Result.isSuccess(result)) {
      expect(result.success.enabled).toBe(false);
      expect(result.success.source).toBe("report-import");
    }
  });

  test("a report that isn't JSON stays out, and isn't counted as landed", () => {
    const landing = build({
      ...empty,
      reports: [{ id: "broken", body: "{not json" }],
    });

    expect(landing.reports.size).toBe(0);
    expect(landing.problems).toEqual([]);
  });

  test("a report with an empty schedule lands to run by hand, and one Automations would refuse is left to the export", () => {
    const landing = build({
      ...empty,
      reports: [
        {
          id: "by-hand",
          body: JSON.stringify({ title: "By hand", schedule: "  " }),
        },
        {
          id: "bad-cron",
          body: JSON.stringify({ title: "Bad", schedule: "often" }),
        },
      ],
    });

    const file = automations(landing).find(
      (each) => each.path === "automations/report-by-hand.md",
    );

    const result = file === undefined ? undefined : parsed(file);

    expect([...landing.reports]).toEqual(["by-hand"]);
    expect(landing.problems).toEqual([]);
    expect(
      result !== undefined && Result.isSuccess(result)
        ? result.success.triggers.map((each) => each._tag)
        : [],
    ).toEqual(["ByHand"]);
    expect(
      landing.files.some(
        (each) => each.path === "automations/report-bad-cron.md",
      ),
    ).toBe(false);
  });

  test("an imported definition that lands on is refused", () => {
    const suggested = automations(build(empty)).find((file) => {
      const result = parsed(file);

      return Result.isSuccess(result) && result.success.source === "suggested";
    });

    const text =
      suggested?.text.replace("enabled: false", "enabled: true") ?? "";

    expect(text).toContain("enabled: true");

    const landing = build({
      ...empty,
      extras: [{ path: "automations/grok-on.md", text }],
    });

    expect(landing.problems.map((each) => each.path)).toEqual([
      "automations/grok-on.md",
    ]);
  });

  test("a machine that names its stages gets only those", () => {
    const landing = build({
      ...empty,
      machines: [
        { id: MachineId.make("machine-c"), stages: ["dotfiles", "skills"] },
      ],
    });

    expect(
      automations(landing)
        .map((file) => file.path)
        .filter((path) => path.includes("machine-c")),
    ).toEqual([
      "automations/machine-machine-c-dotfiles.md",
      "automations/machine-machine-c-skills.md",
    ]);
  });

  test("an imported definition that names no source is refused", () => {
    const landing = build({
      ...empty,
      extras: [
        {
          path: "automations/outside.md",
          text: automations(build(empty))[0]?.text ?? "",
        },
      ],
    });

    expect(landing.problems.map((each) => each.path)).toContain(
      "automations/outside.md",
    );
    expect(
      landing.files.some((each) => each.path === "automations/outside.md"),
    ).toBe(false);
  });

  test("a path that leaves the wiki is refused", () => {
    const landing = build({
      ...empty,
      extras: [{ path: "../outside.md", text: "x" }],
      sort: { pages: { "../escape": "x" }, trims: ["/root"] },
    });

    expect(landing.problems).toHaveLength(3);
    expect(landing.trims).toEqual([]);
  });

  test("the decision sort, trims, interests and coordinator pages land", () => {
    const landing = build({
      ...empty,
      sort: {
        pages: { "repos/owner/name": "# name\n" },
        trims: ["old/page"],
        interests: "# Interests\n",
      },
    });

    const paths = landing.files.map((file) => file.path);

    expect(paths).toContain("repos/owner/name.md");
    expect(paths).toContain("interests.md");
    expect(
      paths.filter((path) => path.startsWith("coordinators/")),
    ).toHaveLength(7);
    expect(landing.trims).toEqual(["old/page.md"]);
  });
});
