/**
 * The `triage` step under `hold` (Try it and the trial): its findings come back
 * as they would, but nothing is marked passed on, so the same issues are found
 * again by the next real run. A real run does mark them. StepState is the
 * worker's real layer over Automations' real `layerSql`, and the triage
 * server is a stand-in `HttpClient`.
 */
import { Service as Automations } from "@upkeep/api/automations/Service";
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

const issues = [
  {
    id: "i1",
    title: "Boom",
    kind: "Crash",
    lastSeen: 5,
    count: 3,
    state: "new",
    label: "worth",
    hosts: ["station"],
  },
  {
    id: "i2",
    title: "Fizz",
    kind: "LogError",
    lastSeen: 4,
    count: 1,
    state: "regressed",
    label: "worth",
  },
];

const server = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(issues), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  ),
);

const layer = Layer.mergeAll(
  stepStateLayer.pipe(
    Layer.provideMerge(runLogLayer),
    Layer.provideMerge(automationsLayer),
  ),
  layerOf({
    settings: { triage: { url: "http://triage.test", token: "secret" } },
  }),
  server,
);

const input: StepInput<"triage"> = StepCall.cases.triage.make({});

const context = (hold: boolean): StepContext => ({
  run: runId("run_1"),
  automation: automationId("triage-watch"),
  coordinator: coordinatorId("upkeep"),
  machine: machineId("worker-a"),
  bindings: {},
  hold,
});

const current = makeCurrent(
  claimedRun({ id: "run_1", automation: "triage-watch", leaseUntil: 0 }),
  "triage",
);

/** Check, then act on what it found, as the executor does. */
const look = (hold: boolean) =>
  Effect.gen(function* () {
    const found = yield* step.check(input, context(hold));

    yield* step.act(found, input, context(hold));

    return found.map((finding) => finding.key);
  });

const session = (steps: ReadonlyArray<boolean>) =>
  Effect.gen(function* () {
    yield* put("triage-watch", definitionText({ id: "triage-watch" }));
    yield* Effect.flatMap(Automations, (automations) => automations.reload());

    const seen: Array<ReadonlyArray<string>> = [];

    for (const hold of steps) seen.push(yield* look(hold));

    return seen;
  }).pipe(Effect.provideService(CurrentRun, current), Effect.provide(layer));

test("a held run finds the same issues again, as nothing was passed on", async () => {
  const seen = await Effect.runPromise(session([true, true]));

  expect(seen[0]).toHaveLength(2);
  expect(seen[1]).toEqual(seen[0]);
});

test("a real run marks them passed on, so the next one finds none", async () => {
  const seen = await Effect.runPromise(session([true, false, false]));

  expect(seen[0]).toHaveLength(2);
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[2]).toEqual([]);
});
