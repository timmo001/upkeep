/**
 * What `live:swap`, `live:rollback` and `live:status` share: running commands,
 * the swap state and its log on this machine, the user units, and waiting for
 * the server and the worker to come back on the build that was asked for.
 * Plain Bun, like the switch runbook's scripts: each function takes what it
 * needs, and a failure throws with a message saying what to do about it.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  containmentOf,
  decodeState,
  dropIn,
  encodeState,
  isContained,
  keepFolders,
  ProtocolCheck,
  swapPaths,
  units,
  workerStepsOf,
  type Containment,
  type SwapState,
  type Unit,
} from "../../packages/api/src/swap.ts";
import { takeSwapLock } from "../../packages/api/src/swap-lock.ts";

export const home = process.env["HOME"] ?? "";

export const paths = swapPaths(home);

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command and waits; a command that can't start is a failure with code 127. */
export const run = async (
  argv: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
  } = {},
): Promise<Ran> => {
  try {
    const child = Bun.spawn([...argv], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: String(error) };
  }
};

export const must = async (
  argv: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
  } = {},
) => {
  const ran = await run(argv, options);

  if (ran.code !== 0)
    throw new Error(
      `${argv.join(" ")} exited ${ran.code}: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-5).join("\n")}`,
    );

  return ran.stdout;
};

/** Runs a command with its output on the terminal, for a long one such as the build or the check. */
export const stream = async (
  argv: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
  } = {},
) => {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdout: "inherit",
    stderr: "inherit",
  });

  return child.exited;
};

export const say = (text: string) => console.log(`==> ${text}`);

export const fail = (text: string): never => {
  throw new Error(text);
};

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const readState = (): SwapState | undefined =>
  existsSync(paths.state)
    ? decodeState(readFileSync(paths.state, "utf8"))
    : undefined;

/** Appends one line to the swap log: what happened, when, and the commits and versions around it. */
export const logEvent = (
  event: string,
  fields: Record<string, string | number | undefined>,
) => {
  mkdirSync(paths.dir, { recursive: true });

  appendFileSync(
    paths.log,
    `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`,
  );
};

/** Points the units at a state's binary and records it; `undefined` removes the drop-ins and the state. */
export const apply = (state: SwapState | undefined) => {
  for (const unit of Object.keys(units) as Array<Unit>) {
    const file = paths.dropIn(unit);

    if (state === undefined) rmSync(file, { force: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, dropIn(unit, paths.binary(state.folder)));
    }
  }

  if (state === undefined) rmSync(paths.state, { force: true });
  else {
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.state, `${encodeState(state)}\n`);
  }

  const keep = new Set(keepFolders(state));

  if (existsSync(paths.dir))
    for (const entry of readdirSync(paths.dir, { withFileTypes: true }))
      if (entry.isDirectory() && !keep.has(entry.name))
        rmSync(`${paths.dir}/${entry.name}`, { recursive: true, force: true });
};

export const systemctl = (...args: ReadonlyArray<string>) =>
  must(["systemctl", "--user", ...args]);

/**
 * Runs `work` holding the swap lock, which a swap, a rollback and the
 * first-party stage's catch-up each take while they change the swap, so a
 * state read inside is still the state when it's replaced.
 */
export const underLock = async <A>(
  what: string,
  work: () => Promise<A>,
): Promise<A> => {
  const release = await takeSwapLock(paths.lock, 180);

  if (release === undefined)
    return fail(
      `Another swap, rollback or hand-back to the package held the swap lock for 3 minutes, so ${what} didn't start. Try again once \`mise run live:status\` shows it settled`,
    );

  try {
    return await work();
  } finally {
    await release();
  }
};

/**
 * Whether `commit` is in `ref`: an ancestor of it, or rebased onto it with
 * every commit of its own patch-equivalent to one in `ref`. `gitArgs` picks
 * the repository, such as `["-C", dir]` or `["--git-dir=..."]`.
 */
export const containmentIn = async (
  gitArgs: ReadonlyArray<string>,
  commit: string,
  ref: string,
): Promise<Containment> => {
  const ancestor = (
    await run(["git", ...gitArgs, "merge-base", "--is-ancestor", commit, ref])
  ).code;

  if (ancestor === 0) return containmentOf(ancestor, undefined);

  const cherry = await run(["git", ...gitArgs, "cherry", ref, commit]);

  return containmentOf(ancestor, cherry.code === 0 ? cherry.stdout : undefined);
};

/**
 * Refuses to swap over a live swap that would be lost: one whose commit is
 * neither on `origin/main` (fetched first, so a push that just landed counts)
 * nor in the history of the commit being swapped, either as an ancestor or
 * rebased (patch-equivalent commits). Someone else's tested build
 * that isn't published yet, and that this branch doesn't include, would be
 * replaced for nothing. `force` skips it. A fetch that fails leaves the
 * `origin/main` this clone has, which can only refuse more, never less.
 */
export const guardLiveSwap = async (
  root: string,
  commit: string,
  was: SwapState | undefined,
  force: boolean,
) => {
  if (was === undefined || force) return;

  const fetched = await run(["git", "-C", root, "fetch", "--quiet", "origin"], {
    env: { GIT_TERMINAL_PROMPT: "0" },
  });

  if (fetched.code !== 0)
    say(
      `couldn't fetch origin (${fetched.stderr.trim().split("\n")[0]}): checking against the origin/main this clone has`,
    );

  const contains = async (descendant: string) =>
    isContained(await containmentIn(["-C", root], was.commit, descendant));

  if ((await contains("origin/main")) || (await contains(commit))) return;

  fail(
    `${was.commit.slice(0, 7)} (${was.version}, swapped at ${was.swappedAt}) is live. It isn't on origin/main and isn't in this branch, so swapping would replace a build that isn't published yet.\nWait for it to land, then rebase onto origin/main and swap again (\`mise run live:status\` shows what's live), or rerun with --force to replace it anyway.`,
  );
};

/**
 * Says what a protocol check found, and fails unless the build matches or
 * `allow` accepts the difference. An unknown side is never a pass.
 */
export const guardProtocol = (
  check: ProtocolCheck,
  next: number | undefined,
  allow: boolean,
  action: "swap" | "roll back",
) => {
  if (ProtocolCheck.guards.Match(check)) return;

  const breaks = ProtocolCheck.guards.Change(check)
    ? `This build speaks protocol ${next}; the live server speaks ${check.live}.\n  The server would refuse the workers on another protocol: ${check.refused.join(", ") || "none connected"} would take no runs until they get a package or release on ${next}.\n  The OpenCode plugin and CLI on other machines speak ${check.live}, so calls whose RPC shape changed fail there.`
    : `Can't check the protocol to ${action}: ${check.why}.`;

  if (!allow)
    fail(
      `${breaks}\n${ProtocolCheck.guards.Change(check) ? "Release as the upkeep-release skill says, or rerun" : "Wait for it, or rerun"} with --allow-protocol to accept that.`,
    );

  say(`accepting a protocol difference:\n  ${breaks}`);
};

/** The server this machine talks to: the environment, else the pairing's. */
export const serverUrl = () => {
  const fromEnv = process.env["UPKEEP_SERVER"];

  if (fromEnv !== undefined && fromEnv !== "")
    return fromEnv.replace(/\/$/, "");

  const file = `${process.env["XDG_CONFIG_HOME"] || `${home}/.config`}/upkeep/client.json`;
  const saved: unknown = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : undefined;

  if (
    typeof saved === "object" &&
    saved !== null &&
    "server" in saved &&
    typeof saved.server === "string"
  )
    return saved.server.replace(/\/$/, "");

  return fail(
    "This machine isn't paired with a server: set UPKEEP_SERVER or run `upkeep pair`",
  );
};

export const health = async (): Promise<
  { version: string; protocol: number } | undefined
> => {
  try {
    const response = await fetch(`${serverUrl()}/api/health`, {
      signal: AbortSignal.timeout(4000),
    });

    if (!response.ok) return undefined;

    const body: unknown = await response.json();

    return typeof body === "object" &&
      body !== null &&
      "version" in body &&
      "protocol" in body &&
      typeof body.version === "string" &&
      typeof body.protocol === "number"
      ? { version: body.version, protocol: body.protocol }
      : undefined;
  } catch {
    return undefined;
  }
};

/** `health`, tried again for about a minute while the server is restarting. */
export const healthRetrying = async () => {
  for (let attempt = 1; ; attempt++) {
    const found = await health();

    if (found !== undefined || attempt >= 12) return found;

    await sleep(5000);
  }
};

/** What a call fails with when the server was down, or went down before it answered. */
const cutOff = /Transport error|empty HTTP response/;

/**
 * One operation through an `upkeep` binary, as the JSON it prints. The server
 * restarts now and then (a package upgrade, a swap), so a call that couldn't
 * reach it, or that it stopped before answering, is tried again for about a
 * minute before it fails.
 */
export const op = async (
  binary: string,
  tag: string,
  input: unknown,
): Promise<unknown> => {
  const [service, name] = tag.split(".");
  const argv = [
    binary,
    service ?? tag,
    name ?? "",
    "--json",
    JSON.stringify(input),
  ];

  for (let attempt = 1; ; attempt++) {
    const ran = await run(argv);

    if (ran.code === 0) return JSON.parse(ran.stdout);

    if (attempt >= 12 || !cutOff.test(ran.stdout))
      return fail(
        `${argv.join(" ")} exited ${ran.code}: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-5).join("\n")}`,
      );

    await sleep(5000);
  }
};

export interface MachineRow {
  readonly id: string;
  readonly version: string;
  readonly protocol: number;
  readonly connected: boolean;
}

export const machines = async (
  binary: string,
): Promise<ReadonlyArray<MachineRow>> => {
  const rows = await op(binary, "machines.list", null);

  return Array.isArray(rows)
    ? rows.flatMap((row): Array<MachineRow> => {
        if (typeof row !== "object" || row === null) return [];

        const { id, version, protocol, connected } = row as Record<
          string,
          unknown
        >;

        return typeof id === "string" &&
          typeof version === "string" &&
          typeof protocol === "number" &&
          typeof connected === "boolean"
          ? [{ id, version, protocol, connected }]
          : [];
      })
    : [];
};

/** The runs that are mid-step, from `upkeep live snapshot`; a restart would cut them off. */
export const runsMidStep = async (binary: string) => {
  const items = await op(binary, "live.snapshot", {});

  return (Array.isArray(items) ? items : []).flatMap((item): Array<string> => {
    if (typeof item !== "object" || item === null) return [];

    const {
      _tag,
      until,
      step,
      automation,
      run: id,
    } = item as Record<string, unknown>;

    return _tag === "Run" && (step !== undefined || until === undefined)
      ? [
          `${String(automation)} (${String(id)})${typeof step === "string" ? ` on ${step}` : ""}`,
        ]
      : [];
  });
};

/** The machine this is, as the server names its worker: the pairing's, else the hostname. */
export const machineId = () =>
  process.env["UPKEEP_LIVE_MACHINE"] ??
  (readFileSync("/etc/hostname", "utf8").trim() || fail("No hostname"));

/** Waits for `check` to hold, polling, printing a dot a few times so a wait is never silent. */
export const waitFor = async <A>(
  what: string,
  seconds: number,
  check: () => Promise<A | undefined>,
): Promise<A> => {
  const deadline = Date.now() + seconds * 1000;
  let waited = 0;

  while (Date.now() < deadline) {
    const found = await check();

    if (found !== undefined) return found;

    await sleep(2000);
    waited += 2;

    if (waited % 20 === 0) say(`still waiting for ${what} (${waited}s)`);
  }

  return fail(`Gave up waiting for ${what} after ${seconds}s`);
};

/**
 * Brings the worker up on the ExecStart systemd now has, whatever state it is
 * in: an active one is drained (a reload is a SIGHUP, which finishes its runs
 * and exits for its service to restart it), and one that is waiting to
 * restart, stopped or failed is restarted at once, a failed one reset first.
 */
export const restartWorker = async () => {
  const active = (
    await run(["systemctl", "--user", "is-active", units.worker.name])
  ).stdout.trim();

  say(
    active === "active"
      ? "draining the worker (it finishes its runs, then restarts)"
      : `the worker is ${active || "not running"}: restarting it`,
  );

  for (const [verb, ...args] of workerStepsOf(active)) {
    const ran = await run(["systemctl", "--user", verb ?? "", ...args]);

    // Resetting a unit that isn't failed is nothing to stop for
    if (ran.code !== 0 && verb !== "reset-failed")
      fail(
        `systemctl --user ${verb} ${args.join(" ")} exited ${ran.code}: ${(ran.stderr || ran.stdout).trim()}`,
      );
  }
};

/**
 * Puts the units on what `apply` wrote: reloads systemd, restarts the server,
 * waits for its health on `version`, then brings the worker up on the new
 * ExecStart (`restartWorker`) and waits for it to reconnect on `version`.
 */
export const restart = async (
  version: string,
  binary: string,
  workerSeconds: number,
) => {
  await systemctl("daemon-reload");

  say("restarting the server");
  await systemctl("restart", units.server.name);

  const ok = await waitFor(
    `the server's health on ${version}`,
    90,
    async () => {
      const found = await health();

      return found?.version === version ||
        (found !== undefined && found.version === version.replace(/^v/, ""))
        ? found
        : undefined;
    },
  );

  say(`server healthy: version ${ok.version}, protocol ${ok.protocol}`);

  await restartWorker();

  const worker = await waitFor(
    `the worker to reconnect on ${version}`,
    workerSeconds,
    async () =>
      (await machines(binary).catch(() => [])).find(
        (machine) =>
          machine.id === machineId() &&
          machine.connected &&
          machine.version === version,
      ),
  );

  say(
    `worker ${worker.id} connected: version ${worker.version}, protocol ${worker.protocol}`,
  );

  return { server: ok, worker };
};
