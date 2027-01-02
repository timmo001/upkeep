/**
 * CheckRunner against Checks' real `layerSql` over `:memory:` and a real
 * worktree: a command that passed at a commit with the same inputs isn't run
 * again, a failure always is, and a changed lockfile makes a pass stale. The
 * commands append to a file, so what ran is read off the disk.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real git and files, outside the service under test */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Sha } from "@upkeep/api/ids";
import { layerSql } from "@upkeep/server/checks/Sql";
import { layerSqlWithoutHousekeeping as logLayer } from "@upkeep/server/log/Sql";
import { recording } from "@upkeep/server/log/testing";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import { expect, test } from "bun:test";
import { Duration, Effect, Layer, ManagedRuntime, Schema } from "effect";
import { TestClock } from "effect/testing";
import { removeRoot, repoSlug, sh, tempRoot } from "../../checkouts/testing.ts";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { CheckRunner, lastLines, layer as runnerLayer } from "./Checks.ts";

const start = Date.parse("2026-12-18T12:00:00.000Z");

const checksLayer = layerSql.pipe(
  Layer.provide(recording([])),
  Layer.provideMerge(logLayer),
  Layer.provideMerge(Store.layerMemory),
  Layer.provideMerge(Config.layerTest()),
  Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
  Layer.provideMerge(TestClock.layer()),
);

const layer = runnerLayer.pipe(
  Layer.provideMerge(runLogLayer),
  Layer.provideMerge(checksLayer),
  Layer.provideMerge(BunServices.layer),
);

const withWorktree = async (
  body: (input: {
    readonly path: string;
    readonly check: (
      command: string,
      limit?: Duration.Duration,
    ) => Promise<{
      readonly passed: boolean;
      readonly skipped: boolean;
      readonly summary: string;
    }>;
    readonly runs: () => number;
    /** Time passes, so Checks can tell a later run from an earlier one. */
    readonly tick: (by?: Duration.Input) => Promise<void>;
  }) => Promise<void>,
) => {
  const root = tempRoot();
  const runtime = ManagedRuntime.make(layer);

  try {
    sh(root, ["init", "--quiet", "-b", "main"]);
    writeFileSync(`${root}/mise.lock`, "one\n");
    writeFileSync(`${root}/.gitignore`, "ran.log\nflag.log\n");
    sh(root, ["add", "-A"]);
    sh(root, ["commit", "--quiet", "-m", "Seed"]);

    const commit = Schema.decodeUnknownSync(Sha)(
      sh(root, ["rev-parse", "HEAD"]),
    );

    const current = makeCurrent(
      claimedRun({ id: "run_1", leaseUntil: 0 }),
      "agent",
    );

    await body({
      path: root,
      check: (command, limit) =>
        runtime.runPromise(
          Effect.gen(function* () {
            const runner = yield* CheckRunner;

            return yield* runner.run({
              worktree: { path: root },
              repo: repoSlug("acme/widgets"),
              commit,
              command,
              kind: "test",
              speed: "full",
              ...(limit !== undefined && { limit }),
            });
          }).pipe(Effect.provideService(CurrentRun, current)),
        ),
      tick: (by = "1 second") => runtime.runPromise(TestClock.adjust(by)),
      runs: () => {
        try {
          return readFileSync(`${root}/ran.log`, "utf8").split("\n").length - 1;
        } catch {
          return 0;
        }
      },
    });
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
};

const passing = "echo ran >> ran.log";

test("a pass at the same commit and inputs isn't run again", async () => {
  await withWorktree(async ({ check, runs }) => {
    expect(await check(passing)).toMatchObject({
      passed: true,
      skipped: false,
    });
    expect(await check(passing)).toMatchObject({ passed: true, skipped: true });
    expect(runs()).toBe(1);
  });
});

test("a failure is run again every time", async () => {
  await withWorktree(async ({ check, runs }) => {
    const failing = "echo ran >> ran.log; exit 1";

    expect(await check(failing)).toMatchObject({
      passed: false,
      skipped: false,
    });
    expect(await check(failing)).toMatchObject({
      passed: false,
      skipped: false,
    });
    expect(runs()).toBe(2);
  });
});

test("a command at its time limit is stopped with what it started, and fails", async () => {
  await withWorktree(async ({ check, runs, path, tick }) => {
    const hung = check(
      "(sleep 2; echo ran >> ran.log) & echo started > flag.log; sleep 60",
      Duration.minutes(30),
    );

    while (!existsSync(`${path}/flag.log`)) await Bun.sleep(20);

    await tick("30 minutes");

    const result = await hung;

    expect(result.passed).toBe(false);
    expect(result.summary).toContain("still running after 30 minutes");
    await Bun.sleep(3000);
    expect(runs()).toBe(0);
  });
}, 20_000);

test("a changed lockfile makes a pass stale", async () => {
  await withWorktree(async ({ check, runs, path }) => {
    await check(passing);
    appendFileSync(`${path}/mise.lock`, "two\n");

    expect(await check(passing)).toMatchObject({
      passed: true,
      skipped: false,
    });
    expect(runs()).toBe(2);
    expect(await check(passing)).toMatchObject({ passed: true, skipped: true });
    expect(runs()).toBe(2);
  });
});

test("a pass after a failure of the same command is persisted, so a third call is skipped", async () => {
  await withWorktree(async ({ check, runs, path, tick }) => {
    const flaky = "test -f flag.log && echo ran >> ran.log";

    expect(await check(flaky)).toMatchObject({ passed: false, skipped: false });

    await tick();
    writeFileSync(`${path}/flag.log`, "on\n");

    expect(await check(flaky)).toMatchObject({ passed: true, skipped: false });
    expect(runs()).toBe(1);

    await tick();

    expect(await check(flaky)).toMatchObject({ passed: true, skipped: true });
    expect(runs()).toBe(1);
  });
});

test("the last 20 lines are what the summary keeps", () => {
  const text = Array.from({ length: 50 }, (_, index) => `line ${index}`).join(
    "\n",
  );

  expect(lastLines(text).split("\n")).toHaveLength(20);
  expect(lastLines(text).endsWith("line 49")).toBe(true);
});
