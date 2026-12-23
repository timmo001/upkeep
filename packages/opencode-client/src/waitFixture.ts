/**
 * Run by `Client.test.ts` in a process of its own, as Bun reads its fetch idle
 * timeout when it starts: the real client waits on a service that says nothing
 * for longer than that, and prints how many times it was asked.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { OpenCode } from "./Client.ts";
import { layerPlatform, register } from "./testing.ts";

const silentFor = 12_000;

let asked = 0;

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        idleTimeout: 0,
        fetch: async () => {
          asked += 1;
          await Bun.sleep(silentFor);

          return new Response(null, { status: 204 });
        },
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  );

  register(root, server.url.origin);

  yield* Effect.flatMap(OpenCode, (opencode) => opencode.wait("ses_1")).pipe(
    // The registration is read as the call is made, so the test's config is
    // provided to the call too, never only to the layer
    Effect.provide(
      OpenCode.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(layerPlatform(root)),
      ),
    ),
  );

  yield* Console.log(`asked ${asked}`);
});

BunRuntime.runMain(
  program.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);
