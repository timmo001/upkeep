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
  decodeState,
  dropIn,
  encodeState,
  keepFolders,
  swapPaths,
  units,
  type SwapState,
  type Unit,
} from "../../packages/api/src/swap.ts";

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

/**
 * One operation through an `upkeep` binary, as the JSON it prints. The server
 * restarts now and then (a package upgrade, a swap), so a call that couldn't
 * reach it is tried again for about a minute before it fails.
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

    if (attempt >= 12 || !ran.stdout.includes("Transport error"))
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
 * Puts the units on what `apply` wrote: reloads systemd, restarts the server,
 * waits for its health on `version`, then drains the worker (a reload is a
 * SIGHUP, which finishes its runs) so it restarts on the new ExecStart, and
 * waits for it to reconnect on `version`.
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

  say("draining the worker (it finishes its runs, then restarts)");
  await systemctl("reload", units.worker.name);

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
