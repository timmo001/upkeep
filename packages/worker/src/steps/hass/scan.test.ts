/**
 * The `hass-scan` scanners over real temporary files, and the report written
 * from them. A scan over generated files counts each file once, in the first
 * bucket it fits; diffing two scans gives exactly the per-section change; the
 * report names every section; and the lifted example covers the code,
 * dependency and check scanners together.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import { renderReport, type SectionFinding } from "./history.ts";
import * as Scan from "./scan.ts";
import type { CodeSection } from "./sections.ts";

const runEffect = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const section: CodeSection = {
  id: "hass",
  type: "code",
  title: "Files holding hass",
  include: ["src/**/*.ts"],
  patterns: {
    old: "hass!: HomeAssistant",
    new: "@consume\\(",
  },
  buckets: [
    { id: "todo", label: "Not started", has: ["old"], lacks: ["new"] },
    {
      id: "done",
      label: "Migrated",
      tone: "good",
      has: ["new"],
      lacks: ["old"],
    },
  ],
  metrics: { reads: "this\\.hass\\b" },
};

const contents = {
  old: "@property() public hass!: HomeAssistant;\n",
  new: "@consume({ context: statesContext }) public states!: unknown;\n",
  read: "const x = this.hass.states;\n",
  none: "export const nothing = 1;\n",
};

const part = gen.constantFrom("old", "new", "read", "none");

const files = gen.array(gen.array(part, { minLength: 0, maxLength: 4 }), {
  minLength: 0,
  maxLength: 6,
});

propTest(
  "a scan counts each file once, in the bucket it fits",
  { maxRuns: 30, timeout: 20_000 },
  property(files, async (made, cx) => {
    const result = await runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();

        yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true });

        for (const [index, parts] of made.entries())
          yield* fs.writeFileString(
            path.join(dir, `src/file${index}.ts`),
            parts.map((each) => contents[each]).join(""),
          );

        return yield* Scan.runCodeSection(
          section,
          {
            repository: "owner/repo",
            branch: "dev",
            path: dir,
            commit: "abc1234",
          },
          new Map(),
        );
      }).pipe(Effect.scoped),
    );

    const has = (parts: ReadonlyArray<string>, name: string) =>
      parts.includes(name);

    const todo = made.filter((p) => has(p, "old") && !has(p, "new")).length;
    const done = made.filter((p) => has(p, "new") && !has(p, "old")).length;

    cx.collect(todo + done === 0 ? "none fit" : "some fit");

    expect(result.counts["todo"] ?? 0).toBe(todo);
    expect(result.counts["done"] ?? 0).toBe(done);
    expect(result.files.length).toBe(todo + done);
    expect(new Set(result.files.map((file) => file.path)).size).toBe(
      result.files.length,
    );

    const reads = made
      .filter(
        (p) =>
          (has(p, "old") || has(p, "new")) && !(has(p, "old") && has(p, "new")),
      )
      .reduce((sum, p) => sum + p.filter((each) => each === "read").length, 0);

    expect(
      result.files.reduce((sum, file) => sum + (file.metrics["reads"] ?? 0), 0),
    ).toBe(reads);
  }),
);

const stateGen = gen.constantFrom("todo", "done", "blocked", "pr");
const keyGen = gen.constantFrom("a.ts", "b.ts", "c.ts", "d.ts", "e.ts");

const itemsGen = gen
  .array(gen.tuple(keyGen, stateGen), { maxLength: 8 })
  .map((pairs) => Object.fromEntries(pairs));

propTest(
  "diffing two scans gives empty changes for identical ones and exact item partitions",
  property(gen.tuple(itemsGen, itemsGen), ([beforeItems, afterItems]) => {
    const snapshotOf = (at: string, items: Record<string, string>) => ({
      at,
      sections: {
        s: { counts: { n: Object.keys(items).length }, items },
      },
    });

    const before = snapshotOf("2026-12-15T00:00:00Z", beforeItems);
    const after = snapshotOf("2026-12-16T00:00:00Z", afterItems);

    const selfDiff = Scan.compareRuns(before, before)?.["s"];

    expect(selfDiff?.added).toEqual([]);
    expect(selfDiff?.removed).toEqual([]);
    expect(selfDiff?.moved).toEqual([]);
    expect(selfDiff?.counts).toEqual({});

    const diff = Scan.compareRuns(before, after)?.["s"];

    expect(diff).toBeDefined();

    if (diff === undefined) return;

    const unchanged = Object.entries(afterItems).filter(
      ([key, value]) => beforeItems[key] === value,
    ).length;

    expect(diff.added.length + diff.moved.length + unchanged).toBe(
      Object.keys(afterItems).length,
    );
    expect(diff.removed.length + diff.moved.length + unchanged).toBe(
      Object.keys(beforeItems).length,
    );
    expect("n" in diff.counts).toBe(
      Object.keys(beforeItems).length !== Object.keys(afterItems).length,
    );
  }),
);

const titles = gen.constantFrom(
  "Files holding hass",
  "Open pull requests",
  "Compatibility checks",
  "Next candidates",
);

propTest(
  "the report names every section",
  property(
    gen.array(gen.tuple(titles, gen.bool()), { minLength: 0, maxLength: 4 }),
    (made) => {
      const unique = [...new Map(made).entries()];

      const sections = unique.map(
        ([title, missing], index): SectionFinding => ({
          id: `s${index}`,
          title,
          headline: `${title.toLowerCase()} ${index}`,
          body: "| a |\n| --- |\n| 1 |",
          missing: missing ? [`${title}: \`src/gone.ts\``] : [],
          holding: index,
          snapshot: { counts: { n: index }, items: {} },
        }),
      );

      const markdown = renderReport({
        title: "Report",
        sections,
        changes: undefined,
      });

      for (const each of sections) {
        expect(markdown).toContain(`<summary>${each.title}</summary>`);
        expect(markdown).toContain(each.headline);
      }

      expect(markdown.includes(":::warning")).toBe(
        sections.some((each) => each.missing.length > 0),
      );
    },
  ),
);

test("scans code buckets, dependencies and checks, and diffs snapshots", async () => {
  await runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();

      yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(dir, "src/todo.ts"),
        "@property() public hass!: HomeAssistant;\nconst x = this.hass.states;",
      );
      yield* fs.writeFileString(
        path.join(dir, "src/done.ts"),
        "@consume({ context: statesContext }) public states!: unknown;",
      );

      const checkout: Scan.ReportCheckout = {
        repository: "owner/repo",
        branch: "dev",
        path: dir,
        commit: "abc1234",
      };

      const code = yield* Scan.runCodeSection(section, checkout, new Map());

      expect(code.counts).toEqual({ todo: 1, done: 1 });

      const deps = yield* Scan.runDependenciesSection(
        {
          id: "next",
          type: "dependencies",
          title: "Next candidates",
          of: "hass",
          buckets: ["todo"],
          property: "hass",
          broadType: "HomeAssistant",
          contexts: { states: ["states"] },
        },
        code,
        dir,
      );

      expect(deps.counts["ready"]).toBe(1);

      const checks = yield* Scan.runChecksSection(
        {
          id: "compat",
          type: "checks",
          title: "Checks",
          checks: [
            {
              title: "Still present",
              file: "src/todo.ts",
              pattern: "HomeAssistant",
              expect: "match",
              finding: "Still uses hass",
            },
            {
              title: "Missing file",
              file: "src/gone.ts",
              pattern: "anything",
              expect: "match",
              finding: "Gone",
            },
          ],
        },
        checkout,
      );

      expect(checks.checks.map((c) => c.state)).toEqual(["active", "missing"]);

      const diff = Scan.compareRuns(
        {
          at: "2026-12-15T00:00:00Z",
          sections: {
            hass: {
              counts: { todo: 2, done: 0 },
              items: { "src/todo.ts": "todo", "src/done.ts": "todo" },
            },
          },
        },
        {
          at: "2026-12-16T00:00:00Z",
          sections: { hass: Scan.sectionSnapshot(code) },
        },
      );

      expect(diff?.["hass"]?.counts).toEqual({
        todo: { before: 2, after: 1 },
        done: { before: 0, after: 1 },
      });
      expect(diff?.["hass"]?.moved).toEqual([
        { key: "src/done.ts", from: "todo", to: "done" },
      ]);

      const sections = [code, deps, checks].map((result): SectionFinding => {
        const described = Scan.describeSection(result);

        return {
          id: result.section.id,
          title: result.section.title,
          headline: Scan.headlineOf(result),
          body: described.body,
          missing: described.missing,
          holding: Scan.holdingOf(result),
          snapshot: Scan.sectionSnapshot(result),
        };
      });

      const markdown = renderReport({
        title: "Test report",
        sections,
        changes: diff,
      });

      expect(markdown).toContain(":::warning");
      expect(markdown).toContain("Since last run: todo 2 -> 1 (-1)");
      expect(sections.map((each) => each.holding)).toEqual([1, 0, 0]);
    }).pipe(Effect.scoped),
  );
});
