/**
 * `mise run live:rollback`: returns this machine to the build it ran before the
 * last swap, or with `--package` to the package's `/usr/bin/upkeep` (the
 * drop-ins and the swap state removed), then verifies health the same way a
 * swap does. Rolling back to the previous swapped build swaps the two, so a
 * second rollback returns to the first. It takes the swap lock, checks the
 * target's protocol against the live server's as a swap does (`--allow-protocol`
 * accepts a difference), and a rollback of a swap that didn't come up never
 * keeps the failed build as the one to return to.
 */
import {
  buildOf,
  protocolCheckOf,
  protocolOf,
  type SwapState,
} from "../../packages/api/src/swap.ts";
import {
  fail,
  guardProtocol,
  healthRetrying,
  logEvent,
  machineId,
  machines,
  must,
  paths,
  readState,
  restart,
  run,
  runsMidStep,
  say,
  apply,
  underLock,
} from "./lib.ts";

export const packageBinary = "/usr/bin/upkeep";

/** The installed package's version, such as `0.0.0.r1477.gd23b569`. */
export const packageVersion = async () =>
  (await must([packageBinary, "--version"])).trim().replace(/^upkeep v?/, "");

export interface RollbackOptions {
  readonly toPackage: boolean;
  readonly force: boolean;
  /** Accept a protocol difference, or a protocol that can't be checked. */
  readonly allowProtocol: boolean;
  /** Whether the build being left becomes the one a second rollback returns to. */
  readonly keepCurrent: boolean;
  /** Why it's happening, for the log. */
  readonly reason: string;
}

/** The protocol of the installed package, read from its commit in the repository; `undefined` when git can't say. */
const packageProtocol = async (state: SwapState, version: string) => {
  const commit = buildOf(version)?.commit;

  if (commit === undefined) return undefined;

  const git = (...args: ReadonlyArray<string>) =>
    run(["git", `--git-dir=${state.gitDir}`, ...args]);

  await git("fetch", "--quiet", "origin");

  const source = await git("show", `${commit}:packages/api/src/protocol.ts`);

  return source.code === 0 ? protocolOf(source.stdout) : undefined;
};

/** A rollback by a caller that already holds the swap lock. */
export const rollbackHolding = async (options: RollbackOptions) => {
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
  const version = toPackage ? await packageVersion() : undefined;
  const target = toPackage ? undefined : state.previous;
  if (options.allowProtocol)
    say("not checking the protocol (--allow-protocol)");
  else {
    const targetProtocol =
      version === undefined
        ? target?.protocol
        : await packageProtocol(state, version);
    const liveHealth = await healthRetrying();

    guardProtocol(
      protocolCheckOf(
        targetProtocol,
        liveHealth?.protocol,
        machineId(),
        liveHealth === undefined ? [] : await machines("upkeep"),
      ),
      targetProtocol,
      false,
      "roll back",
    );
  }

  if (version !== undefined) {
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

  if (target === undefined) return fail("No previous swapped build");

  const next: SwapState = {
    ...target,
    gitDir: state.gitDir,
    swappedAt: new Date().toISOString(),
    ...(options.keepCurrent
      ? {
          previous: {
            commit: state.commit,
            version: state.version,
            folder: state.folder,
            protocol: state.protocol,
          },
        }
      : {}),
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

export const rollback = (options: RollbackOptions) =>
  underLock("the rollback", () => rollbackHolding(options));

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));

  try {
    const done = await rollback({
      toPackage: args.has("--package"),
      force: args.has("--force"),
      allowProtocol: args.has("--allow-protocol"),
      keepCurrent: true,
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
