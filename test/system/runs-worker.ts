/**
 * One worker for the `runs` suite, run as a process of its own so the suite
 * can kill it outright: W1's real runtime dialling the server's channel over
 * a real WebSocket with its seeded token. Its only step is a stand-in `noop`
 * (C4's lands in wave 3) that appends each attempt it runs to a file, so the
 * suite sees which machine ran what: `burst` takes a moment, so both workers
 * get some, and `hang`'s first attempt never ends, so it can be killed
 * mid-run.
 *
 * Arguments: server URL, machine, token secret, config path, runs file.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import { defineStep } from "@upkeep/api/steps";
import * as Runtime from "@upkeep/worker/runtime/Runtime";
import { CurrentRun, registerSteps } from "@upkeep/worker/runtime/Steps";
import { Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

const [server = "", machine = "", secret = "", config = "", ran = ""] =
  process.argv.slice(2);

const noop = defineStep({
  id: "noop",
  check: (_input, context) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const current = yield* CurrentRun;
      const attempt = current.run.lease?.attempt ?? 1;

      yield* fs
        .writeFileString(
          ran,
          `${JSON.stringify({ run: context.run, automation: context.automation, attempt, machine })}\n`,
          { flag: "a" },
        )
        .pipe(Effect.orDie);

      if (context.automation === "hang" && attempt === 1)
        return yield* Effect.never;

      if (context.automation === "burst") yield* Effect.sleep("300 millis");

      return [];
    }),
  act: () =>
    Effect.succeed({
      outcome: "nothing",
      summary: "",
      findings: [],
      outputs: [],
      agent: false,
    }),
});

const steps = registerSteps([noop]).pipe(Layer.provide(BunServices.layer));

Runtime.layerWith(
  {
    server,
    machine: Schema.decodeSync(MachineId)(machine),
    token: Redacted.make(secret),
    config,
    version: "0.0.0-test",
    reportLoad: false,
  },
  steps,
).pipe(Layer.provide(FetchHttpClient.layer), Layer.launch, BunRuntime.runMain);
