/**
 * Starts the trial: the branch build on its own port, state folder and
 * machine name, with a store X1's import made from a fresh backup copy and
 * every automation's outputs held. It refuses to start when its environment
 * carries any live setting (an events queue, a GitHub App or bot key, a
 * Triage token or a push key), naming which, and refuses to keep a server
 * whose first Try it doesn't come back held. It reads the live events queue's
 * count once, here, and `stop.ts` reads it again to show nothing was taken.
 * On a trial that's already running it reports that and does nothing.
 *
 *   UPKEEP_TRIAL_CONFIG=<file> bun scripts/trial/start.ts
 */
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  alive,
  call,
  field,
  healthy,
  liveEventCount,
  loadConfig,
  plan,
  readState,
  refusal,
  refusals,
  run,
  serverEnv,
  serverUrl,
  statePath,
  tokenPath,
  type TrialConfig,
  writeState,
} from "./kit.ts";

const fill = (command: ReadonlyArray<string>, config: TrialConfig) =>
  command.map((part) =>
    part
      .replaceAll("{backup}", config.backup)
      .replaceAll("{stateDir}", config.stateDir)
      .replaceAll("{wikiDir}", config.wikiDir),
  );

const waitForHealth = async (config: TrialConfig, pid: number) => {
  for (let tries = 0; tries < 120; tries++) {
    if (await healthy(config)) return true;

    if (!alive(pid)) return false;

    await Bun.sleep(500);
  }

  return false;
};

/** Whether the first Try it came back with every output held, as the server's `hold` switch makes it. */
const outputsHeld = async (config: TrialConfig) => {
  const queued = await call(config, "automations", "tryIt", {
    automation: config.tryIt,
  });

  return field(field(queued, "run"), "hold") === true;
};

/** The run's outcome as the exit code: 0 started or already running, 1 refused. */
export const start = async (
  config: TrialConfig,
  env: Readonly<Record<string, string | undefined>>,
  say: (line: string) => void,
) => {
  const planned = plan(config, env);

  if (!planned.ok) {
    say(refusal(planned.refused));

    return 1;
  }

  const earlier = readState(config);

  if (
    earlier !== undefined &&
    earlier.stoppedAt === undefined &&
    alive(earlier.pid) &&
    (await healthy(config))
  ) {
    say(
      `The trial is already running at ${serverUrl(config)} (pid ${earlier.pid}).`,
    );

    return 0;
  }

  mkdirSync(config.stateDir, { recursive: true });
  mkdirSync(config.wikiDir, { recursive: true });

  const liveEventsAtStart = await liveEventCount(config);

  say(`The live events queue holds ${liveEventsAtStart}.`);

  const imported = join(config.stateDir, "imported");

  if (!existsSync(imported)) {
    const ran = await run(
      fill(config.importCommand, config),
      serverEnv(config, env),
    );

    if (ran.code !== 0) {
      say(`The import failed (exit ${ran.code}): ${ran.stderr.trim()}`);

      return 1;
    }

    writeFileSync(imported, `${new Date().toISOString()}\n`);
    say("Imported the backup copy.");
  }

  const log = openSync(join(config.stateDir, "server.log"), "a");

  const child = Bun.spawn([...config.upkeep, "serve"], {
    env: planned.env,
    stdout: log,
    stderr: log,
    detached: true,
  });

  child.unref();

  if (!(await waitForHealth(config, child.pid))) {
    say(
      `The trial server didn't come up; see ${join(config.stateDir, "server.log")}.`,
    );

    return 1;
  }

  if (!existsSync(tokenPath(config))) {
    const issued = await run(
      [...config.upkeep, "token", "issue", "--scope", "cli", "--name", "trial"],
      planned.env,
    );

    if (issued.code !== 0) {
      child.kill();
      say(`Couldn't issue the trial's token: ${issued.stderr.trim()}`);

      return 1;
    }

    writeFileSync(tokenPath(config), `${issued.stdout.trim()}\n`, {
      mode: 0o600,
    });
  }

  const held = await outputsHeld(config).catch((error: unknown) => {
    say(`The first Try it didn't answer: ${String(error)}`);

    return false;
  });

  if (!held) {
    child.kill();
    say(
      `Refusing to keep the trial: its first Try it of ${config.tryIt} didn't show the outputs held. Check UPKEEP_HOLD reaches the server.`,
    );

    return 1;
  }

  writeState(config, {
    pid: child.pid,
    startedAt: new Date().toISOString(),
    liveEventsAtStart,
  });

  say(
    `The trial is running at ${serverUrl(config)} (pid ${child.pid}), outputs held, state in ${config.stateDir}. State file: ${statePath(config)}.`,
  );

  return 0;
};

if (import.meta.main) {
  // The live keys are looked for before the config is, so a bad environment is named even with no config
  const refused = refusals(process.env);

  if (refused.length > 0) {
    console.log(refusal(refused));
    process.exit(1);
  }

  process.exit(await start(loadConfig(process.env), process.env, console.log));
}
