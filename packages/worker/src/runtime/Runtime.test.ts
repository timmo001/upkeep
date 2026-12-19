/**
 * W1's real runtime against the real server: the host on `BunHttpServer` at
 * a spare port, with every landed service over a store in a temporary
 * folder, and `Runtime.layer` dialling its channel over a real WebSocket with
 * a worker token the server issued, and with the worker's own step registry
 * (`labels`). The worker says hello, so the server knows the machine, holds
 * it connected and has what it said. The hello's `steps` are the config's,
 * and none, as here, means every step, as the contract says, so `labels`
 * isn't named in it. The `boot` system suite can't carry this yet, as Tear's
 * Effect hosts have no WebSockets.
 */
import { expect, test } from "bun:test";
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { Effect, FileSystem, Layer, Schedule } from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";
import * as Runtime from "./Runtime.ts";

const machine = MachineId.make("box");

/** The host as the binary serves it, over a store in `stateDir`. */
const server = (stateDir: string) =>
  Host.layer.pipe(
    Layer.provide(DashboardFiles.fromBundle({})),
    Layer.provideMerge(Services.layer),
    Layer.provide(GitHubConfig.layerTest()),
    Layer.provide(Secrets.layerRandom),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(Config.layerTest({ stateDir })),
    Layer.provideMerge(BunHttpServer.layerTest),
  );

/** A worker config whose checkouts stay in `folder`. */
const configIn = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${folder}/worker.json`;

    yield* fs.writeFileString(
      path,
      JSON.stringify({
        checkouts: {
          mirrors: `${folder}/git`,
          worktrees: `${folder}/worktrees`,
        },
      }),
    );

    return path;
  });

test("a worker dials the server's channel with its token and says hello", async () => {
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped();

        return yield* Effect.gen(function* () {
          const infra = yield* Infra;
          const machines = yield* Machines;

          const issued = yield* infra.issueToken({
            name: "worker",
            scope: "worker",
            machine,
          });

          const base = yield* HttpServer.addressFormattedWith(Effect.succeed);
          const config = yield* configIn(folder);

          // The worker gets a scope of its own, so it hangs up before the server stops
          const connected = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* Layer.build(
                Runtime.layer({
                  server: base,
                  machine,
                  token: issued.secret,
                  config,
                  version: "0.0.0-test",
                }).pipe(Layer.provide(FetchHttpClient.layer)),
              );

              return yield* machines.list().pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("50 millis"),
                  until: (known) => known.some((each) => each.connected),
                }),
                Effect.timeout("10 seconds"),
              );
            }),
          );

          return connected.map((each) => ({
            id: each.id,
            connected: each.connected,
            protocol: each.protocol,
            version: each.version,
            steps: each.capabilities.steps,
          }));
        }).pipe(Effect.provide(server(folder)));
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(seen).toEqual([
    {
      id: machine,
      connected: true,
      protocol,
      version: "0.0.0-test",
      steps: [],
    },
  ]);
});
