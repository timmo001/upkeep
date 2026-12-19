/**
 * The one lock on a machine's swap: `live:swap`, `live:rollback` and the
 * first-party stage's catch-up each hold it while they read the swap state and
 * change it, so none of them acts on a state another has already replaced.
 * It is flock(1) on `swap.lock`, held by a small child (`flock <file> cat`)
 * that lives while this process keeps its stdin open: the kernel drops the
 * lock when the child exits, so a crashed holder never leaves it stuck.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Takes the lock, waiting up to `waitSeconds` for another holder (not at all
 * when 0), and returns what releases it; `undefined` means another holder had
 * it for that long. A machine without flock(1) is an error.
 */
export const takeSwapLock = async (
  file: string,
  waitSeconds: number,
): Promise<(() => Promise<void>) | undefined> => {
  mkdirSync(dirname(file), { recursive: true });

  const child = (() => {
    try {
      return Bun.spawn(
        [
          "flock",
          "-x",
          ...(waitSeconds > 0 ? ["-w", String(waitSeconds)] : ["-n"]),
          file,
          "sh",
          "-c",
          "echo held; exec cat",
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );
    } catch (error) {
      throw new Error(
        `Can't run flock to take the swap lock: ${String(error)}`,
      );
    }
  })();

  const reader = child.stdout.getReader();
  const first = await reader.read();

  if (
    first.value !== undefined &&
    new TextDecoder().decode(first.value).startsWith("held")
  ) {
    reader.releaseLock();

    return async () => {
      await child.stdin.end();
      await child.exited;
    };
  }

  const code = await child.exited;

  // flock exits 1 when it gave up waiting; anything else is flock itself failing
  if (code === 1) return undefined;

  throw new Error(
    `flock exited ${code} taking the swap lock: ${(await new Response(child.stderr).text()).trim()}`,
  );
};
