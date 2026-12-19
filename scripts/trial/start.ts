/**
 * Starts the trial: the branch build on its own port, state folder and
 * machine name, with a store X1's import made from a fresh backup copy and
 * every automation's outputs held. It refuses to start when its environment
 * carries any live setting (an events queue, a GitHub App or bot key, a
 * Triage token or a push key), naming which, and refuses to keep a server
 * whose outputs aren't held (a run queued by hand must come back held) or
 * that still has push subscriptions from the backup, which it removes first.
 * It reads the live events queue's
 * count once, here, and `stop.ts` reads it again to show nothing was taken.
 * On a trial that's already running it reports that and does nothing.
 *
 *   UPKEEP_TRIAL_CONFIG=<file> bun scripts/trial/start.ts
 */
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  alive,
  type Caller,
  caller,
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
  type TrialScope,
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

/**
 * Whether a run queued by hand comes back with its outputs held, which only
 * the server's `hold` switch (`UPKEEP_HOLD`) does: Try it always holds, so it
 * can't tell. The run is cancelled straight away, and when the gate refuses
 * to queue one there is nothing to show, so that counts as not held.
 */
export const outputsHeld = async (cli: Caller, automation: string) => {
  const queued = await cli("runs", "queue", {
    automation,
    fired: { _tag: "ByHand", by: "cli" },
  });

  const run = field(queued, "run");
  const id = field(run, "id");

  if (typeof id === "string") await cli("runs", "cancel", { run: id });

  return field(run, "hold") === true;
};

const subscriptionIds = async (cli: Caller) => {
  const listed = await cli("notifier", "subscriptions");

  return (Array.isArray(listed) ? listed : []).flatMap((each) => {
    const id = field(each, "id");

    return typeof id === "string" ? [id] : [];
  });
};

/**
 * Removes every push subscription the import brought from the live backup,
 * and returns how many are left (0 when it worked). The Notifier makes its own
 * VAPID keys and sends pushes whatever `UPKEEP_HOLD` says, so a subscription
 * of a live device would be sent the trial's notifications. Removing one is
 * the dashboard's call, so it takes the dashboard's token.
 */
export const clearSubscriptions = async (cli: Caller, dashboard: Caller) => {
  for (const id of await subscriptionIds(cli))
    await dashboard("notifier", "unsubscribe", { id });

  return (await subscriptionIds(cli)).length;
};

export const issueToken = async (
  config: TrialConfig,
  env: Readonly<Record<string, string>>,
  scope: TrialScope,
) => {
  const path = tokenPath(config, scope);

  if (existsSync(path)) return undefined;

  const issued = await run(
    [
      ...config.upkeep,
      "token",
      "issue",
      "--scope",
      scope,
      "--name",
      `trial ${scope}`,
    ],
    env,
  );

  if (issued.code !== 0) return issued.stderr.trim();

  writeFileSync(path, `${issued.stdout.trim()}\n`, { mode: 0o600 });

  return undefined;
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

  for (const scope of ["cli", "dashboard"] as const) {
    const failed = await issueToken(config, planned.env, scope);

    if (failed !== undefined) {
      child.kill();
      say(`Couldn't issue the trial's ${scope} token: ${failed}`);

      return 1;
    }
  }

  const cli = caller(config);

  const left = await clearSubscriptions(cli, caller(config, "dashboard")).catch(
    (error: unknown) => {
      say(`Couldn't clear the push subscriptions: ${String(error)}`);

      return -1;
    },
  );

  if (left !== 0) {
    child.kill();
    say(
      `Refusing to keep the trial: ${left < 0 ? "its push subscriptions couldn't be cleared" : `${left} push subscriptions from the backup are still there`}, so it could push to live devices.`,
    );

    return 1;
  }

  say("Cleared the push subscriptions the backup brought.");

  const held = await outputsHeld(cli, config.tryIt).catch((error: unknown) => {
    say(`The outputs-held check didn't answer: ${String(error)}`);

    return false;
  });

  if (!held) {
    child.kill();
    say(
      `Refusing to keep the trial: a run queued by hand of ${config.tryIt} didn't come back held. Check UPKEEP_HOLD reaches the server.`,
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
