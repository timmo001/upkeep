/**
 * The restart decision: a lapsed run is cut off by a restart exactly when its
 * worker's process, or the server's, started after its last heartbeat.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { cutByRestart } from "./restart.ts";

const time = gen.int({ min: 0, max: 1_000_000 });

propTest(
  "a worker or server that started after the last beat cut the run off, and one that started before it didn't",
  property(
    gen.tuple(time, time, time),
    ([lastBeat, workerStartedAt, serverStartedAt]) => {
      expect(cutByRestart({ lastBeat, workerStartedAt, serverStartedAt })).toBe(
        workerStartedAt > lastBeat || serverStartedAt > lastBeat,
      );
    },
  ),
);

propTest(
  "a worker that said hello again as the same process, so started before the last beat, leaves the run alone",
  property(gen.tuple(time, time), ([startedAt, gap]) => {
    expect(
      cutByRestart({
        lastBeat: startedAt + gap,
        workerStartedAt: startedAt,
        serverStartedAt: startedAt,
      }),
    ).toBe(false);
  }),
);

propTest(
  "a machine nobody knows cuts nothing off unless the server restarted",
  property(gen.tuple(time, time), ([lastBeat, serverStartedAt]) => {
    expect(
      cutByRestart({
        lastBeat,
        workerStartedAt: undefined,
        serverStartedAt,
      }),
    ).toBe(serverStartedAt > lastBeat);
  }),
);
