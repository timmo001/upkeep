/**
 * `upkeep selftest` run in process: it passes, naming each step it passed
 * and leaving no folder behind, and it fails with the step named when the
 * worker can't connect (its secret is one the server never issued).
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, Exit, FileSystem, Option, Redacted } from "effect";
import { tmpdir } from "node:os";
import { endedWithNothing, SelftestFailed, selftest } from "./selftest.ts";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(BunServices.layer), Effect.exit),
  );

const folders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(tmpdir());

  return names.filter((name) => name.startsWith("upkeep-selftest-"));
});

test("a run that ends in anything but nothing fails the step, so it is never reported as passed", async () => {
  const ok = await run(endedWithNothing("nothing"));
  const bad = await run(endedWithNothing("failed"));

  const failure = Exit.isFailure(bad)
    ? Option.getOrUndefined(Exit.findErrorOption(bad))
    : undefined;

  expect(Exit.isSuccess(ok)).toBe(true);
  expect(failure).toBeInstanceOf(SelftestFailed);
  expect(failure?.step).toBe("the run ends");
  expect(failure?.message).toContain("failed");
});

test("selftest passes, step by step, and leaves no folder behind", async () => {
  const seen: Array<string> = [];

  const before = await run(folders);

  const exit = await run(
    selftest({
      report: (step) => Effect.sync(() => void seen.push(step)),
    }),
  );

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(seen.at(-1)).toBe("the log has the run");
  expect(seen).toContain("the run ends");
  expect(await run(folders)).toEqual(before);
}, 40_000);

test("it fails naming the step when the worker can't connect", async () => {
  const seen: Array<string> = [];

  const exit = await run(
    selftest({
      workerSecret: Redacted.make("upk_never-issued"),
      within: "2 seconds",
      report: (step) => Effect.sync(() => void seen.push(step)),
    }),
  );

  const failure = Exit.isFailure(exit)
    ? Option.getOrUndefined(
        Exit.findErrorOption(exit) ?? Option.none<SelftestFailed>(),
      )
    : undefined;

  expect(failure?.step).toBe("the worker connects");
  expect(seen).not.toContain("the worker connects");
}, 40_000);
