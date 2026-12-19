/**
 * What every trial script shares: the trial's settings, read at run time from
 * the file `UPKEEP_TRIAL_CONFIG` names (so the port, folders and machine name
 * live in the private overlay and nothing in this repository names a machine),
 * the refusal of live keys, the environment the trial server gets, its state
 * file, and calls to the branch build's `upkeep` CLI.
 *
 * The scripts sit outside the workspace packages, so they take no
 * dependencies of their own: JSON is read through small guards, and the
 * trial server is only ever spoken to through its CLI.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What the trial config file holds. */
export interface TrialConfig {
  /** The trial server's own port. */
  readonly port: number;
  /** The trial's own state folder, kept after it stops for the evidence. */
  readonly stateDir: string;
  /** The trial's own wiki checkout. */
  readonly wikiDir: string;
  /** The machine name the trial's worker and sessions use. */
  readonly machine: string;
  /** The branch build's command, such as `["upkeep"]`. */
  readonly upkeep: ReadonlyArray<string>;
  /** Prints the live events queue's count and nothing else; run at start and at stop. */
  readonly liveEventCount: ReadonlyArray<string>;
  /**
   * X1's import of a backup copy into the trial's state folder, with
   * `{backup}`, `{stateDir}` and `{wikiDir}` filled in.
   */
  readonly importCommand: ReadonlyArray<string>;
  /** The fresh backup copy the import reads. */
  readonly backup: string;
  /** The backup copy's kept GitHub events, one `github.Event` JSON per line. */
  readonly events: string;
  /** The automation the first Try it runs to prove outputs are held. */
  readonly tryIt: string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

const text = (value: unknown, key: string) => {
  const found = field(value, key);

  if (typeof found !== "string" || found === "")
    throw new Error(`The trial config needs "${key}" as text`);

  return found;
};

const words = (value: unknown, key: string) => {
  const found = field(value, key);

  if (
    !Array.isArray(found) ||
    found.length === 0 ||
    !found.every((each) => typeof each === "string")
  )
    throw new Error(
      `The trial config needs "${key}" as a command: a list of text`,
    );

  return found.map(String);
};

/** The config as `value` says it, or an error naming what's wrong. */
export const parseConfig = (value: unknown): TrialConfig => {
  const port = field(value, "port");

  if (typeof port !== "number" || !Number.isInteger(port) || port < 1)
    throw new Error(`The trial config needs "port" as a whole number`);

  return {
    port,
    stateDir: text(value, "stateDir"),
    wikiDir: text(value, "wikiDir"),
    machine: text(value, "machine"),
    upkeep:
      isRecord(value) && "upkeep" in value
        ? words(value, "upkeep")
        : ["upkeep"],
    liveEventCount: words(value, "liveEventCount"),
    importCommand: words(value, "import"),
    backup: text(value, "backup"),
    events: text(value, "events"),
    tryIt: text(value, "tryIt"),
  };
};

export const configFile = (
  env: Readonly<Record<string, string | undefined>>,
) => {
  const path = env["UPKEEP_TRIAL_CONFIG"];

  if (path === undefined || path === "")
    throw new Error(
      "Set UPKEEP_TRIAL_CONFIG to the trial's config file (port, stateDir, wikiDir, machine, liveEventCount, import, backup, events, tryIt)",
    );

  return path;
};

export const loadConfig = (
  env: Readonly<Record<string, string | undefined>>,
) => {
  const path = configFile(env);

  if (!existsSync(path))
    throw new Error(`The trial config ${path} isn't there`);

  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
};

/** Settings that would let the trial reach the live system. Refused by name. */
export const liveKeys = [
  "UPKEEP_GITHUB_APP_ID",
  "UPKEEP_GITHUB_APP_PRIVATE_KEY",
  "UPKEEP_GITHUB_USER_TOKEN",
  "UPKEEP_EVENTS_QUEUE_ACCOUNT",
  "UPKEEP_EVENTS_QUEUE_ID",
  "UPKEEP_EVENTS_QUEUE_TOKEN",
] as const;

/** Beyond `liveKeys`: any other GitHub App, events queue, Triage token or push key setting. */
const liveShapes = [
  /^UPKEEP_(GITHUB|EVENTS_QUEUE)_/,
  /TRIAGE.*(TOKEN|KEY|SECRET)/,
  /PUSH.*(TOKEN|KEY|SECRET)|(TOKEN|KEY|SECRET).*PUSH/,
  /VAPID/,
];

const isLive = (key: string) =>
  liveKeys.some((each) => each === key) ||
  liveShapes.some((shape) => shape.test(key));

/** The live settings `env` carries, by name. */
export const refusals = (env: Readonly<Record<string, string | undefined>>) =>
  Object.keys(env)
    .filter((key) => env[key] !== undefined && isLive(key))
    .toSorted();

/** What the trial says when it refuses to start for the live settings `refused` names. */
export const refusal = (refused: ReadonlyArray<string>) =>
  `Refusing to start: the environment carries ${refused.join(", ")}. The trial takes no live keys, so it can't take webhooks, push, comment or notify. Unset them and start again.`;

/** What the trial server is given, and nothing else: its own folders, port and name, and outputs held. */
export const serverEnv = (
  config: TrialConfig,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const kept: Record<string, string> = {};

  for (const key of [
    "PATH",
    "HOME",
    "LANG",
    "TZ",
    "UPKEEP_ZONE",
    "UPKEEP_WORK_TIME_COMMAND",
  ]) {
    const value = env[key];

    if (value !== undefined) kept[key] = value;
  }

  return {
    ...kept,
    UPKEEP_STATE_DIR: config.stateDir,
    UPKEEP_WIKI_DIR: config.wikiDir,
    UPKEEP_HOSTNAME: "127.0.0.1",
    UPKEEP_PORT: String(config.port),
    UPKEEP_MACHINE: config.machine,
    UPKEEP_HOLD: "true",
  };
};

/** Whether the trial may start in `env`: the live settings it carries, or the environment it would run in. */
export const plan = (
  config: TrialConfig,
  env: Readonly<Record<string, string | undefined>>,
) => {
  const refused = refusals(env);

  return refused.length > 0
    ? ({ ok: false, refused } as const)
    : ({ ok: true, env: serverEnv(config, env) } as const);
};

export const serverUrl = (config: TrialConfig) =>
  `http://127.0.0.1:${config.port}`;

/** What the state file keeps between the scripts. */
export interface TrialState {
  readonly pid: number;
  readonly startedAt: string;
  readonly liveEventsAtStart: number;
  readonly liveEventsAtEnd?: number;
  readonly stoppedAt?: string;
}

export const statePath = (config: TrialConfig) =>
  join(config.stateDir, "trial.json");

/** The token the scripts call as: `cli` for most, `dashboard` for what only the dashboard may do. */
export type TrialScope = "cli" | "dashboard";

export const tokenPath = (config: TrialConfig, scope: TrialScope = "cli") =>
  join(
    config.stateDir,
    scope === "cli" ? "trial.token" : "trial.dashboard.token",
  );

export const readState = (config: TrialConfig): TrialState | undefined => {
  const path = statePath(config);

  if (!existsSync(path)) return undefined;

  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  const pid = field(value, "pid");
  const startedAt = field(value, "startedAt");
  const start = field(value, "liveEventsAtStart");
  const end = field(value, "liveEventsAtEnd");
  const stoppedAt = field(value, "stoppedAt");

  if (
    typeof pid !== "number" ||
    typeof startedAt !== "string" ||
    typeof start !== "number"
  )
    throw new Error(`${path} isn't a trial state file`);

  return {
    pid,
    startedAt,
    liveEventsAtStart: start,
    ...(typeof end === "number" && { liveEventsAtEnd: end }),
    ...(typeof stoppedAt === "string" && { stoppedAt }),
  };
};

export const writeState = (config: TrialConfig, state: TrialState) =>
  writeFileSync(statePath(config), `${JSON.stringify(state, null, 2)}\n`);

/** Whether the trial server answers its health check. */
export const healthy = async (config: TrialConfig) => {
  try {
    return (await fetch(`${serverUrl(config)}/api/health`)).ok;
  } catch {
    return false;
  }
};

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command to its end. */
export const run = async (
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): Promise<Ran> => {
  const child = Bun.spawn([...command], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { code, stdout, stderr };
};

/** The live events queue's count, from the command the config names. */
export const liveEventCount = async (config: TrialConfig) => {
  const ran = await run(config.liveEventCount, serverEnv(config, process.env));
  const count = Number(ran.stdout.trim());

  if (ran.code !== 0 || !Number.isInteger(count))
    throw new Error(
      `The live event count command didn't print a count (exit ${ran.code}): ${ran.stderr.trim() || ran.stdout.trim()}`,
    );

  return count;
};

/**
 * One call to the trial server's CLI, with the trial's token for `scope`, and
 * what it printed as JSON. It is only ever pointed at the trial server's own
 * address.
 */
export const call = async (
  config: TrialConfig,
  service: string,
  op: string,
  input?: unknown,
  scope: TrialScope = "cli",
): Promise<unknown> => {
  const token = readFileSync(tokenPath(config, scope), "utf8").trim();

  const ran = await run(
    [
      ...config.upkeep,
      service,
      op,
      ...(input === undefined ? [] : ["--json", JSON.stringify(input)]),
    ],
    {
      ...serverEnv(config, process.env),
      UPKEEP_SERVER: serverUrl(config),
      UPKEEP_TOKEN: token,
    },
  );

  if (ran.code !== 0)
    throw new Error(`upkeep ${service} ${op} failed: ${ran.stderr.trim()}`);

  return ran.stdout.trim() === "" ? undefined : JSON.parse(ran.stdout);
};

/** A call to the trial server, already bound to a token. */
export type Caller = (
  service: string,
  op: string,
  input?: unknown,
) => Promise<unknown>;

export const caller =
  (config: TrialConfig, scope: TrialScope = "cli"): Caller =>
  (service, op, input) =>
    call(config, service, op, input, scope);
