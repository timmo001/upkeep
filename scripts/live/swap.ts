/**
 * `mise run live:swap`: puts a tested branch build live on this machine in
 * place of its package, without touching pacman's files, so a change can be
 * proved on the real server and worker before CI has built the package.
 *
 * It refuses unless the worktree is clean and committed, `mise run check`
 * passed for exactly that tree (the Checks cache, or `--check` runs and
 * records it), the build's protocol matches the live one (or `--allow-protocol`
 * accepts what that breaks; a live server that doesn't answer is no match
 * either), no run is mid-step, and the live swap, if any, is on `origin/main`
 * (as the commit or rebased onto it) or in this build's history (or `--force`
 * replaces it anyway). It then
 * builds, and under the swap lock (shared with `live:rollback` and the
 * first-party stage's catch-up) checks for runs and the live swap again,
 * installs the binary under `~/.local/lib/upkeep/<version>/`
 * (keeping the previous one), points the units at it with a systemd drop-in,
 * restarts the server, brings the worker up on it and waits for both to be
 * healthy on the new version. A swap that doesn't come up is rolled back at
 * once, to the build before it. The first-party stage removes the drop-ins
 * when the package it installs contains this commit, or a rebase of it. A swap
 * of the commit that is already live does nothing and says so, unless `--force`.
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
  decodeFreshAnswer,
  isNamedFresh,
  protocolCheckOf,
  protocolOf,
  swapVersion,
  type SwapState,
} from "../../packages/api/src/swap.ts";
import {
  fail,
  guardLiveSwap,
  guardProtocol,
  healthRetrying,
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
  underLock,
} from "./lib.ts";
import { syncPlugin } from "./plugin.ts";
import { rollbackHolding } from "./rollback.ts";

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

const isFresh = async (query: Record<string, unknown>) =>
  isNamedFresh(
    decodeFreshAnswer(await op("upkeep", "checks.fresh", query)),
    checkName,
  );

/** Says so, and is true, when `commit` is already the live swap and `--force` didn't ask for it again. */
const alreadyLive = (
  was: SwapState | undefined,
  commit: string,
  force: boolean,
) => {
  if (force || was?.commit !== commit) return false;

  say(
    `${was.version} is already live: nothing built or restarted. Rerun with --force to swap it again`,
  );

  return true;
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

  // A retry of what's live would restart the server and worker for nothing
  if (alreadyLive(readState(), commit, options.force)) return undefined;

  // Early, so a swap that will be refused doesn't first spend a check; again
  // under the lock, as another can land while this one checks and builds
  await guardLiveSwap(root, commit, readState(), options.force);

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

  const nextProtocol =
    protocolOf(readFileSync(`${root}/packages/api/src/protocol.ts`, "utf8")) ??
    fail("Can't read protocol");
  const liveHealth = await healthRetrying();

  guardProtocol(
    protocolCheckOf(
      nextProtocol,
      liveHealth?.protocol,
      machineId(),
      liveHealth === undefined ? [] : await machines("upkeep"),
    ),
    nextProtocol,
    options.allowProtocol,
    "swap",
  );

  const midStep = async () => {
    const busy = await runsMidStep("upkeep");

    if (busy.length > 0)
      fail(
        `Runs are mid-step, and the restart would cut them off:\n  ${busy.join("\n  ")}\nWait for them, or rerun with --force`,
      );
  };

  if (!options.force) await midStep();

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

  // The build took a while: from here the swap is read, changed and checked
  // again for runs under the lock, so a hand-back or another swap can't
  // interleave and a run that started meanwhile isn't cut off
  const live = await underLock("the swap", async () => {
    if (!options.force) await midStep();

    const was = readState();

    if (alreadyLive(was, commit, options.force)) return undefined;

    await guardLiveSwap(root, commit, was, options.force);

    mkdirSync(dirname(target), { recursive: true });
    // Written beside and renamed, as a running binary can't be written over
    copyFileSync(binary, `${target}.new`);
    chmodSync(`${target}.new`, 0o755);
    renameSync(`${target}.new`, target);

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

    try {
      return await restart(version, target, 600);
    } catch (error) {
      say(
        `the swap didn't come up: ${error instanceof Error ? error.message : String(error)}`,
      );
      say("rolling back");

      // The failed build is the current state; the rollback goes to what was there before and doesn't keep it
      await rollbackHolding({
        toPackage: false,
        force: true,
        allowProtocol: true,
        keepCurrent: false,
        reason: "the swap didn't come up",
      });

      return fail("The swap failed and was rolled back");
    }
  });

  // Once it's healthy, so a swap that is rolled back never moves the checkout
  if (live === undefined) return undefined;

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
