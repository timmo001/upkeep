/**
 * `mise run live:rollback`: returns this machine to the build it ran before the
 * last swap, or with `--package` to the package's `/usr/bin/upkeep` (the
 * drop-ins and the swap state removed), then verifies health the same way a
 * swap does. Rolling back to the previous swapped build swaps the two, so a
 * second rollback returns to the first.
 */
import { buildOf, type SwapState } from "../../packages/api/src/swap.ts";
import {
  fail,
  logEvent,
  must,
  paths,
  readState,
  restart,
  runsMidStep,
  say,
  apply,
} from "./lib.ts";

export const packageBinary = "/usr/bin/upkeep";

/** The installed package's version, such as `0.0.0.r1477.gd23b569`. */
export const packageVersion = async () =>
  (await must([packageBinary, "--version"])).trim().replace(/^upkeep v?/, "");

export interface RollbackOptions {
  readonly toPackage: boolean;
  readonly force: boolean;
  /** Why it's happening, for the log. */
  readonly reason: string;
}

export const rollback = async (options: RollbackOptions) => {
  const state = readState();

  if (state === undefined)
    return fail(
      "This machine runs the package already: there is no swap to roll back",
    );

  if (!options.force) {
    const busy = await runsMidStep("upkeep");

    if (busy.length > 0)
      return fail(
        `Runs are mid-step, and the restart would cut them off:\n  ${busy.join("\n  ")}\nWait for them, or rerun with --force`,
      );
  }

  const toPackage = options.toPackage || state.previous === undefined;

  if (toPackage) {
    const version = await packageVersion();

    say(`rolling back ${state.version} to the package ${version}`);
    apply(undefined);
    logEvent("rollback", {
      reason: options.reason,
      from: state.version,
      to: version,
      target: "package",
    });

    const live = await restart(version, packageBinary, 600);

    return { to: version, ...live };
  }

  const target = state.previous;

  if (target === undefined) return fail("No previous swapped build");

  const next: SwapState = {
    ...target,
    gitDir: state.gitDir,
    swappedAt: new Date().toISOString(),
    previous: {
      commit: state.commit,
      version: state.version,
      folder: state.folder,
      protocol: state.protocol,
    },
  };

  say(`rolling back ${state.version} to ${target.version}`);
  apply(next);
  logEvent("rollback", {
    reason: options.reason,
    from: state.version,
    to: target.version,
    target: "previous",
  });

  const live = await restart(target.version, paths.binary(target.folder), 600);

  return { to: target.version, ...live };
};

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));

  try {
    const done = await rollback({
      toPackage: args.has("--package"),
      force: args.has("--force"),
      reason: "by hand",
    });

    say(
      `rolled back to ${done.to} (${buildOf(done.to)?.commit ?? "no commit"})`,
    );
    say(
      "the live checkout and its plugin are not rewound: a rollback never discards commits",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
