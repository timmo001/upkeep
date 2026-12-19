/**
 * Properties of the trial's evidence: proof 12 passes or fails on the budgets
 * alone, whatever the Log's other rows say (an error row from another proof
 * doesn't fail it, and no logged days doesn't pass it), and evidence from a
 * trial that isn't running says to run it before `stop.ts`.
 */
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Budgets,
  budgetsHold,
  collect,
  judge,
  notRunning,
  proofs,
  reportOf,
} from "./evidence.ts";
import { parseConfig } from "./kit.ts";

const budgets = (over: Partial<Budgets> = {}): Budgets => ({
  paint: { raw: 3_000_000, gzip: 900_000, files: 4 },
  store: 30_000_000,
  days: [
    { day: "2026-12-21", runs: 210 },
    { day: "2026-12-22", runs: 340 },
  ],
  ...over,
});

const error = {
  at: "2026-12-21T10:00:00Z",
  kind: "run",
  level: "error",
  text: "A worker was killed and the run was requeued",
  run: "run_1",
};

const headline = (markdown: string) =>
  markdown.split("\n").find((line) => line.startsWith("## 12."));

const report = (log: Parameters<typeof judge>[1], each: Budgets) =>
  reportOf(
    proofs.map((proof) => judge(proof, log)),
    each,
  );

test("proof 12 passes on its budgets though another proof's row is an error", () => {
  const markdown = report([error], budgets());

  expect(headline(markdown)).toBe("## 12. Budgets: passed");
  expect(markdown).toContain(
    "## 10. A killed worker and an old protocol: failed",
  );
});

test("proof 12 fails with no logged days, rather than passing for having nothing to count", () => {
  const markdown = report([], budgets({ days: [] }));

  expect(budgetsHold(budgets({ days: [] }))).toBe(false);
  expect(headline(markdown)).toBe("## 12. Budgets: failed");
  expect(markdown).toContain("No runs are logged");
});

test("proof 12 fails over either budget", () => {
  expect(
    budgetsHold(budgets({ paint: { raw: 6_700_000, gzip: 1, files: 1 } })),
  ).toBe(false);
  expect(
    budgetsHold(budgets({ days: [{ day: "2026-12-21", runs: 600 }] })),
  ).toBe(false);
  expect(budgetsHold(budgets())).toBe(true);
});

test("evidence from a trial that isn't running says to run it before stop.ts", async () => {
  const folder = mkdtempSync(join(tmpdir(), "upkeep-trial-evidence-"));

  const config = parseConfig({
    port: 1,
    stateDir: folder,
    wikiDir: join(folder, "wiki"),
    machine: "trial-machine",
    liveEventCount: ["true"],
    import: ["true"],
    backup: join(folder, "backup"),
    events: join(folder, "events.jsonl"),
    tryIt: "selftest",
  });

  await expect(collect(config)).rejects.toThrow("before stop.ts");
  expect(notRunning(config)).toContain("run it before stop.ts");
});
