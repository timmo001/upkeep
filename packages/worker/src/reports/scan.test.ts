/**
 * Unit tests for structured report scanners (`code`, `checks`, `dependencies`)
 * and snapshot diffing against real temporary files.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import * as Scan from "./scan";

const runEffect = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

describe("structured report scanners", () => {
  test("scans code buckets, dependencies, checks and diffs snapshots", async () => {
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

        const code = yield* Scan.runCodeSection(
          {
            id: "hass",
            type: "code",
            title: "Files holding hass",
            repository: "owner/repo",
            branch: "dev",
            include: ["src/**/*.ts"],
            patterns: {
              old: "hass!: HomeAssistant",
              new: "@consume\\(",
            },
            buckets: [
              {
                id: "todo",
                label: "Not started",
                has: ["old"],
                lacks: ["new"],
              },
              { id: "done", label: "Migrated", has: ["new"], lacks: ["old"] },
            ],
            metrics: { reads: "this\\.hass\\b" },
          },
          checkout,
          new Map(),
        );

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
            repository: "owner/repo",
            branch: "dev",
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

        expect(checks.checks.map((c) => c.state)).toEqual([
          "active",
          "missing",
        ]);

        const prev: Scan.RunSnapshot = {
          at: "2026-12-15T00:00:00Z",
          sections: {
            hass: {
              counts: { todo: 2, done: 0 },
              items: { "src/todo.ts": "todo", "src/done.ts": "todo" },
            },
          },
        };

        const curr: Scan.RunSnapshot = {
          at: "2026-12-16T00:00:00Z",
          sections: { hass: Scan.sectionSnapshot(code) },
        };

        const diff = Scan.compareRuns(prev, curr);

        expect(diff?.["hass"]?.counts).toEqual({
          todo: { before: 2, after: 1 },
          done: { before: 0, after: 1 },
        });
        expect(diff?.["hass"]?.moved).toEqual([
          { key: "src/done.ts", from: "todo", to: "done" },
        ]);

        const md = Scan.renderStructuredMarkdown({
          title: "Test report",
          results: [code, deps, checks],
          changes: diff,
          summary: "One file migrated.",
          dashboardUrl: "https://upkeep.example/reports/test",
        });

        expect(md).toContain("One file migrated.");
        expect(md).toContain(":::warning");
        expect(md).toContain(
          "[Open full report in Upkeep](https://upkeep.example/reports/test)",
        );
      }).pipe(Effect.scoped),
    );
  });

  const stateGen = gen.constantFrom("todo", "done", "blocked", "pr");
  const keyGen = gen.constantFrom("a.ts", "b.ts", "c.ts", "d.ts", "e.ts");

  const itemsGen = gen
    .array(gen.tuple(keyGen, stateGen), { maxLength: 8 })
    .map((pairs) => Object.fromEntries(pairs));

  propTest(
    "compareRuns produces empty diffs for identical snapshots and exact item partitions",
    property(gen.tuple(itemsGen, itemsGen), ([beforeItems, afterItems]) => {
      const before: Scan.RunSnapshot = {
        at: "2026-12-15T00:00:00Z",
        sections: {
          s: {
            counts: { n: Object.keys(beforeItems).length },
            items: beforeItems,
          },
        },
      };

      const after: Scan.RunSnapshot = {
        at: "2026-12-16T00:00:00Z",
        sections: {
          s: {
            counts: { n: Object.keys(afterItems).length },
            items: afterItems,
          },
        },
      };

      const selfDiff = Scan.compareRuns(before, before);

      expect(selfDiff?.["s"]?.added).toEqual([]);
      expect(selfDiff?.["s"]?.removed).toEqual([]);
      expect(selfDiff?.["s"]?.moved).toEqual([]);
      expect(selfDiff?.["s"]?.counts).toEqual({});

      const diff = Scan.compareRuns(before, after)?.["s"];

      expect(diff).toBeDefined();

      if (diff === undefined) return;

      const unchangedCount = Object.entries(afterItems).filter(
        ([key, value]) => beforeItems[key] === value,
      ).length;

      expect(diff.added.length + diff.moved.length + unchangedCount).toBe(
        Object.keys(afterItems).length,
      );
      expect(diff.removed.length + diff.moved.length + unchangedCount).toBe(
        Object.keys(beforeItems).length,
      );
    }),
  );
});
