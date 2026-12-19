/**
 * Stops the trial and leaves its state folder for the evidence. It reads the
 * live events queue's count again and fails if it isn't what it was at start,
 * which is the plan's check that the trial took no live events. On a trial
 * that isn't running it does nothing.
 *
 *   UPKEEP_TRIAL_CONFIG=<file> bun scripts/trial/stop.ts
 */
import {
  alive,
  healthy,
  liveEventCount,
  loadConfig,
  readState,
  type TrialConfig,
  writeState,
} from "./kit.ts";

const waitForExit = async (pid: number) => {
  for (let tries = 0; tries < 60; tries++) {
    if (!alive(pid)) return true;

    await Bun.sleep(250);
  }

  return false;
};

/** The outcome as the exit code: 0 stopped or not running, 1 when the live count moved or the server wouldn't stop. */
export const stop = async (
  config: TrialConfig,
  say: (line: string) => void,
) => {
  const state = readState(config);

  if (state === undefined || state.stoppedAt !== undefined) {
    say("The trial isn't running.");

    return 0;
  }

  // Only the pid the trial started, and only while it still answers as the trial
  if (alive(state.pid) && (await healthy(config))) {
    process.kill(state.pid, "SIGTERM");

    if (!(await waitForExit(state.pid))) {
      say(`The trial server (pid ${state.pid}) didn't stop in 15 seconds.`);

      return 1;
    }
  }

  const liveEventsAtEnd = await liveEventCount(config);

  writeState(config, {
    ...state,
    liveEventsAtEnd,
    stoppedAt: new Date().toISOString(),
  });

  if (liveEventsAtEnd !== state.liveEventsAtStart) {
    say(
      `The live events queue held ${state.liveEventsAtStart} at start and holds ${liveEventsAtEnd} now. The trial is stopped; its state is in ${config.stateDir}.`,
    );

    return 1;
  }

  say(
    `The trial is stopped, and the live events queue still holds ${liveEventsAtEnd}. Its state is in ${config.stateDir}.`,
  );

  return 0;
};

if (import.meta.main)
  process.exit(await stop(loadConfig(process.env), console.log));
