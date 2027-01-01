/**
 * The last limit on `upkeep worker`'s exit, so a drain or a close that hangs
 * never leaves a worker half gone: `systemctl stop` has systemd's limit, but a
 * reload has none. It is a plain timer and `process.exit`, outside Effect and
 * unref'd, so nothing Effect still waits for can hold it up and it holds up
 * no clean exit. It can't fire while the event loop itself is blocked.
 */
import type { Watch } from "@upkeep/worker";
import { drainFor } from "@upkeep/worker/runtime/Handlers";
import { Context, Duration } from "effect";
import { drainedExitCode } from "./drain.ts";

export interface Limits {
  /** From the drain's end, and from a SIGTERM. */
  readonly stop: Duration.Duration;
  /** From the first SIGHUP, should the drain never end. */
  readonly firstHangup: Duration.Duration;
  /** From the second, which cuts the drain's wait short. */
  readonly secondHangup: Duration.Duration;
}

/** Only a test sets it, to shorten the waits. */
export const ExitLimits = Context.Reference<Limits>(
  "@upkeep/cli/exit-limit/ExitLimits",
  {
    defaultValue: () => ({
      // A clean stop can take 9 s, 3 to tell the server and 6 to hand the runs
      // back, and `upkeep-worker.service` kills at 10
      stop: Duration.millis(9_500),
      // A drain gives runs `drainFor`, then up to 6 s to be handed back
      firstHangup: Duration.sum(drainFor, Duration.seconds(20)),
      secondHangup: Duration.seconds(20),
    }),
  },
);

export const exitLimit = (limits: Limits): Watch => {
  let hangups = 0;
  let terminated = false;

  const arm = (limit: Duration.Duration, since: string) => {
    const millis = Duration.toMillis(limit);

    setTimeout(() => {
      const code = terminated ? 130 : drainedExitCode;

      console.error(
        `The worker was still running ${millis / 1000} s after ${since}, so it exits ${code} without waiting any longer`,
      );
      process.exit(code);
    }, millis).unref();
  };

  return {
    signalled: (signal) => {
      if (signal === "SIGTERM") {
        terminated = true;
        arm(limits.stop, "SIGTERM");

        return;
      }

      hangups += 1;

      if (hangups === 1) arm(limits.firstHangup, "its first SIGHUP");

      if (hangups === 2) arm(limits.secondHangup, "its second SIGHUP");
    },
    drained: () => arm(limits.stop, "its drain ended"),
  };
};
