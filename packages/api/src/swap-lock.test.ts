/**
 * The swap lock against the real flock(1): one holder at a time, a second
 * taker gives up (immediately, or after its wait) rather than sharing it, and
 * it is free again once released.
 */
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeSwapLock } from "./swap-lock.ts";

const file = () =>
  join(mkdtempSync(join(tmpdir(), "upkeep-lock-")), "swap.lock");

test("a second taker finds it busy while it's held, and gets it once it's released", async () => {
  const lock = file();
  const release = await takeSwapLock(lock, 0);

  expect(release).toBeDefined();
  expect(await takeSwapLock(lock, 0)).toBeUndefined();
  expect(await takeSwapLock(lock, 1)).toBeUndefined();

  await release?.();

  const second = await takeSwapLock(lock, 0);

  expect(second).toBeDefined();

  await second?.();
});

test("a taker that waits gets the lock as soon as the holder lets go", async () => {
  const lock = file();
  const release = await takeSwapLock(lock, 0);
  const waiting = takeSwapLock(lock, 10);

  await Bun.sleep(300);
  await release?.();

  const second = await waiting;

  expect(second).toBeDefined();

  await second?.();
});
