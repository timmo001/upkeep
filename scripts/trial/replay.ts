/**
 * Feeds the backup copy's kept GitHub events into the trial's
 * `github.ingest`, in their original order and with their original spacing,
 * so the trial sees a day as the live server did. The events come from the
 * file the config names (never the live queue), and go only to the trial
 * server. The server de-duplicates by delivery, so a replay can be resumed or
 * repeated. `--speed 60` plays an hour in a minute, and `--speed 0` doesn't
 * wait.
 *
 *   UPKEEP_TRIAL_CONFIG=<file> bun scripts/trial/replay.ts [--speed <n>]
 */
import { readFileSync } from "node:fs";
import { call, field, loadConfig, type TrialConfig } from "./kit.ts";

export interface Replayed {
  readonly at: number;
  readonly event: unknown;
}

/** The events in a JSONL file, in their original order: by when they were received, then as written. */
export const readEvents = (jsonl: string): ReadonlyArray<Replayed> =>
  jsonl
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const event: unknown = JSON.parse(line);
      const received = field(event, "receivedAt");
      const at =
        typeof received === "string" ? Date.parse(received) : Number.NaN;

      if (Number.isNaN(at))
        throw new Error(`Line ${index + 1} has no receivedAt time`);

      return { at, event, index };
    })
    .toSorted((a, b) => a.at - b.at || a.index - b.index)
    .map(({ at, event }) => ({ at, event }));

export interface Batch {
  /** How long to wait before this batch, in milliseconds of the original day. */
  readonly after: number;
  readonly events: ReadonlyArray<unknown>;
}

/** Events received in the same second go together, as one call; the gap between batches is the original one. */
export const batches = (
  events: ReadonlyArray<Replayed>,
): ReadonlyArray<Batch> => {
  const out: Array<{ after: number; start: number; events: Array<unknown> }> =
    [];
  let last = events[0]?.at ?? 0;

  for (const { at, event } of events) {
    const current = out.at(-1);

    if (
      current !== undefined &&
      at - current.start < 1000 &&
      current.events.length < 50
    )
      current.events.push(event);
    else
      out.push({
        after: out.length === 0 ? 0 : at - last,
        start: at,
        events: [event],
      });

    last = at;
  }

  return out.map(({ after, events: each }) => ({ after, events: each }));
};

/** Plays the file into the trial; returns how many events it sent. */
export const replay = async (
  config: TrialConfig,
  speed: number,
  say: (line: string) => void,
) => {
  const planned = batches(readEvents(readFileSync(config.events, "utf8")));
  let sent = 0;

  for (const batch of planned) {
    if (speed > 0 && batch.after > 0) await Bun.sleep(batch.after / speed);

    await call(config, "github", "ingest", { events: batch.events });

    sent += batch.events.length;

    say(`Replayed ${sent} events.`);
  }

  return sent;
};

if (import.meta.main) {
  const at = process.argv.indexOf("--speed");
  const speed = at === -1 ? 1 : Number(process.argv[at + 1]);

  if (!(speed >= 0)) {
    console.error("--speed takes a number of 0 or more");
    process.exit(2);
  }

  const sent = await replay(loadConfig(process.env), speed, console.log);

  console.log(`Replayed ${sent} events in all.`);
}
