/**
 * `mise run live:swap`: puts a tested branch build live on this machine in
 * place of its package, without touching pacman's files, so a change can be
 * proved on the real server and worker before CI has built the package.
 *
 * It refuses unless the worktree is clean and committed, `mise run check`
 * passed for exactly that tree (the Checks cache, or `--check` runs and
 * records it), the build's protocol matches the live one (or `--allow-protocol`
 * accepts what that breaks), and no run is mid-step. It then builds, installs
 * the binary under `~/.local/lib/upkeep/<version>/` (keeping the previous
 * one), points the units at it with a systemd drop-in, restarts the server,
 * drains the worker and waits for both to be healthy on the new version. A
 * swap that doesn't come up is rolled back at once. The first-party stage
 * removes the drop-ins when the package it installs contains this commit.
 */
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  refusedMachines,
  swapVersion,
  type SwapState,
} from "../../packages/api/src/swap.ts";
import {
  fail,
  health,
  logEvent,
  machineId,
  machines,
  must,
  op,
  paths,
  readState,
  restart,
  runsMidStep,
  say,
  stream,
  apply,
} from "./lib.ts";
import { syncPlugin } from "./plugin.ts";
import { rollback } from "./rollback.ts";

const checkName = "mise run check";

/** What a check's result depends on besides the commit, as the worker's check runner hashes it. */
const inputFiles = [
  "mise.toml",
  "mise.lock",
  "bun.lock",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
];

const sha256 = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

const inputsOf = (root: string, status: string) =>
  sha256(
    [
      ...inputFiles.map((name) => {
        try {
          return `${name}:${sha256(readFileSync(`${root}/${name}`, "utf8"))}`;
        } catch {
          return `${name}:-`;
        }
      }),
      `status:${status}`,
    ].join("\n"),
  );

const git = (root: string, ...args: ReadonlyArray<string>) =>
  must(["git", "-C", root, ...args]);

const isFresh = async (query: Record<string, unknown>) => {
  const freshness = await op("upkeep", "checks.fresh", query);

  return (
    typeof freshness === "object" &&
    freshness !== null &&
    "_tag" in freshness &&
    freshness._tag === "Fresh"
  );
};

export const swap = async (options: {
  readonly check: boolean;
  readonly force: boolean;
  readonly allowProtocol: boolean;
  /** Check everything, recording the check when `check` is set, then stop before building. */
  readonly dryRun: boolean;
}) => {
  const root = resolve(
    (await git(process.cwd(), "rev-parse", "--show-toplevel")).trim(),
  );

  const status = await git(root, "status", "--porcelain");

  if (status.trim() !== "")
    fail(
      `The worktree isn't clean and committed:\n${status}Commit the change (and rebase it onto what you'll push) before swapping`,
    );

  const commit = (await git(root, "rev-parse", "HEAD")).trim();
  const count = Number((await git(root, "rev-list", "--count", "HEAD")).trim());
  const gitDir = resolve(
    root,
    (await git(root, "rev-parse", "--git-common-dir")).trim(),
  );
  const origin = (await git(root, "remote", "get-url", "origin")).trim();
  const repo =
    /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(origin)?.[1] ??
    fail(`Can't read the repository from origin ${origin}`);

  const base = (
    JSON.parse(readFileSync(`${root}/packages/cli/package.json`, "utf8")) as {
      version: string;
    }
  ).version;
  const version = swapVersion(base, count, commit);

  const query = {
    repo,
    commit,
    name: checkName,
    speed: "full",
    inputs: inputsOf(root, status),
  };

  if (await isFresh(query))
    say(`${checkName} passed at ${commit.slice(0, 7)} already`);
  else if (!options.check) {
    fail(
      `${checkName} hasn't passed for ${commit.slice(0, 7)} with these inputs. Run \`mise run live:swap --check\` to run it and record the result, or record a pass you ran yourself`,
    );
  } else {
    const session =
      process.env["OPENCODE_SESSION_ID"] ??
      fail(
        "Recording a check needs OPENCODE_SESSION_ID, the session running it",
      );

    const started = await op("upkeep", "checks.start", {
      key: `swap:${repo}@${commit}:${query.inputs.slice(0, 16)}:${Date.now().toString(16)}`,
      ...query,
      kind: "lint",
      ran: { _tag: "Session", session },
    });

    const id = (started as { id: string }).id;

    say(`running ${checkName}`);

    const code = await stream(["mise", "run", "check"], { cwd: root });

    await op("upkeep", "checks.finish", {
      check: id,
      passed: code === 0,
      summary: code === 0 ? "passed" : `exited ${code}`,
    });

    if (code !== 0) fail(`${checkName} failed, so nothing was swapped`);
  }

  // A check must not have left the tree changed
  if ((await git(root, "status", "--porcelain")).trim() !== "")
    fail("The check changed the worktree; commit that first");

  const nextProtocol = Number(
    /export const protocol = (\d+);/.exec(
      readFileSync(`${root}/packages/api/src/protocol.ts`, "utf8"),
    )?.[1] ?? fail("Can't read protocol"),
  );
  const liveHealth = await health();
  const rows = await machines("upkeep");
  const refused = refusedMachines(nextProtocol, machineId(), rows);

  if (liveHealth !== undefined && liveHealth.protocol !== nextProtocol) {
    const breaks = `This build speaks protocol ${nextProtocol}; the live server speaks ${liveHealth.protocol}.\n  The server would refuse the workers on another protocol: ${refused.join(", ") || "none connected"} would take no runs until they get a package or release on ${nextProtocol}.\n  The OpenCode plugin and CLI on other machines speak ${liveHealth.protocol}, so calls whose RPC shape changed fail there.`;

    if (!options.allowProtocol)
      fail(
        `${breaks}\nRelease as the upkeep-release skill says, or rerun with --allow-protocol to accept that.`,
      );

    say(`accepting a protocol change:\n  ${breaks}`);
  }

  if (!options.force) {
    const busy = await runsMidStep("upkeep");

    if (busy.length > 0)
      fail(
        `Runs are mid-step, and the restart would cut them off:\n  ${busy.join("\n  ")}\nWait for them, or rerun with --force`,
      );
  }

  if (options.dryRun) {
    say(
      `dry run: ${version} passes every check and could be swapped in now; nothing was built or changed`,
    );

    return undefined;
  }

  say(`building ${version}`);

  const built = await stream(["mise", "run", "build"], {
    cwd: root,
    env: { UPKEEP_BUILD_VERSION: version },
  });

  if (built !== 0) fail("The build failed, so nothing was swapped");

  const binary = `${root}/dist/upkeep`;
  const reported = (await must([binary, "--version"])).trim();

  if (!reported.endsWith(version))
    fail(`The build reports "${reported}", not ${version}`);

  const folder = version;
  const target = paths.binary(folder);

  mkdirSync(dirname(target), { recursive: true });
  // Written beside and renamed, as a running binary can't be written over
  copyFileSync(binary, `${target}.new`);
  chmodSync(`${target}.new`, 0o755);
  renameSync(`${target}.new`, target);

  const was = readState();

  const previous =
    was === undefined
      ? undefined
      : was.folder === folder
        ? was.previous
        : {
            commit: was.commit,
            version: was.version,
            folder: was.folder,
            protocol: was.protocol,
          };

  const state: SwapState = {
    commit,
    version,
    folder,
    protocol: nextProtocol,
    gitDir,
    swappedAt: new Date().toISOString(),
    ...(previous === undefined ? {} : { previous }),
  };

  logEvent("swap", {
    commit,
    version,
    from: was?.version ?? "package",
    protocol: nextProtocol,
  });
  say(`putting ${version} live`);
  apply(state);

  let live;

  try {
    live = await restart(version, target, 600);
  } catch (error) {
    say(
      `the swap didn't come up: ${error instanceof Error ? error.message : String(error)}`,
    );
    say("rolling back");

    // The failed build is now the current state, so the rollback goes to what was there before
    await rollback({
      toPackage: false,
      force: true,
      reason: "the swap didn't come up",
    });

    return fail("The swap failed and was rolled back");
  }

  // Once it's healthy, so a swap that is rolled back never moves the checkout
  const plugin = await syncPlugin(gitDir, commit);

  logEvent("plugin", { commit, note: plugin });

  return { ...live, plugin };
};

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));

  try {
    const live = await swap({
      check: args.has("--check"),
      force: args.has("--force"),
      allowProtocol: args.has("--allow-protocol"),
      dryRun: args.has("--dry-run"),
    });

    if (live === undefined) process.exit(0);

    say(
      `live: server ${live.server.version} (protocol ${live.server.protocol}), worker ${live.worker.id} ${live.worker.version}`,
    );
    say(live.plugin);
    say(
      "roll back with `mise run live:rollback`; `mise run live:status` shows where this machine is",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
