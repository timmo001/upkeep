/**
 * The `kestrel-health` step under `hold` (Try it and the trial): it reads and
 * finds as it would, but a held run records no problem as open and neither
 * clears one nor logs it cleared. A real run does both. StepState and the Log
 * are the real ones over `:memory:`, and Kestrel is a stand-in `HttpClient`
 * whose one source can be connected or not.
 */
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { StepCall, type StepContext, type StepInput } from "@upkeep/api/steps";
import {
  definitionText,
  layer as automationsLayer,
  put,
} from "@upkeep/server/automations/testing";
import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { layerOf } from "../../runtime/Config.ts";
import {
  automationId,
  claimedRun,
  coordinatorId,
  machineId,
  makeCurrent,
  runId,
} from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";

const kestrel = (control: { connected: boolean }) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify([
              {
                id: "s1",
                connection: {
                  connected: control.connected,
                  since: null,
                  error: control.connected ? null : "Refused",
                },
                details: false,
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      ),
    ),
  );

const layer = (control: { connected: boolean }) =>
  Layer.mergeAll(
    stepStateLayer.pipe(
      Layer.provideMerge(runLogLayer),
      Layer.provideMerge(automationsLayer),
    ),
    layerOf({
      settings: { kestrel: { url: "http://kestrel.test", token: "secret" } },
    }),
    kestrel(control),
  );

const input: StepInput<"kestrel-health"> = StepCall.cases[
  "kestrel-health"
].make({});

const context = (hold: boolean): StepContext => ({
  run: runId("run_1"),
  automation: automationId("kestrel-watch"),
  coordinator: coordinatorId("upkeep"),
  machine: machineId("worker-a"),
  bindings: {},
  hold,
});

const current = makeCurrent(
  claimedRun({ id: "run_1", automation: "kestrel-watch", leaseUntil: 0 }),
  "kestrel-health",
);

interface Look {
  readonly connected: boolean;
  readonly hold: boolean;
}

/** One look at Kestrel: how many problems the check found, and how many "cleared" rows the Log holds after. */
const session = (looks: ReadonlyArray<Look>) => {
  const control = { connected: false };

  return Effect.gen(function* () {
    yield* put("kestrel-watch", definitionText({ id: "kestrel-watch" }));
    yield* Effect.flatMap(Automations, (automations) => automations.reload());

    const log = yield* Log;
    const seen: Array<{ found: number; cleared: number }> = [];

    for (const look of looks) {
      control.connected = look.connected;

      const found = yield* step.check(input, context(look.hold));

      yield* step.act(found, input, context(look.hold));

      const page = yield* log.read({ limit: 50 });

      seen.push({
        found: found.length,
        cleared: page.entries.filter((entry) => entry.text.includes("cleared"))
          .length,
      });
    }

    return seen;
  }).pipe(
    Effect.provideService(CurrentRun, current),
    Effect.provide(layer(control)),
  );
};

const down = (hold: boolean): Look => ({ connected: false, hold });
const up = (hold: boolean): Look => ({ connected: true, hold });

test("a held run records nothing as open, so the problem is found again", async () => {
  const seen = await Effect.runPromise(session([down(true), down(true)]));

  expect(seen.map((each) => each.found)).toEqual([1, 1]);
});

test("a held run neither clears an open problem nor logs it cleared", async () => {
  const seen = await Effect.runPromise(
    session([
      down(false), // reported and recorded open
      down(false), // still open, not found again
      up(true), // held: it looks cleared, but nothing changes
      down(false), // so it's still open, and still not found again
    ]),
  );

  expect(seen.map((each) => each.found)).toEqual([1, 0, 0, 0]);
  expect(seen.map((each) => each.cleared)).toEqual([0, 0, 0, 0]);
});

test("a real run clears it and logs it once, and it's found again if it returns", async () => {
  const seen = await Effect.runPromise(
    session([down(false), up(true), up(false), up(false), down(false)]),
  );

  expect(seen.map((each) => each.found)).toEqual([1, 0, 0, 0, 1]);
  expect(seen.map((each) => each.cleared)).toEqual([0, 0, 1, 1, 1]);
});
