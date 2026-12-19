/**
 * What the local-host system suites share. Tear 0.4.0 carries a WebSocket's
 * URL between its hosts but not its headers, and a worker's token rides in
 * the upgrade's `authorization` header, so these suites run the server in
 * their own process, as the binary assembles it, and each worker as a Bun
 * process of its own over a real WebSocket.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { Clock, Effect, FileSystem, Layer, Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** The server as the binary assembles it, over a store and wiki in `folder`, on `clock` when given. */
export const serverLayer = (folder: string, clock?: Clock.Clock) => {
  const server = Host.layer.pipe(
    Layer.provide(DashboardFiles.fromBundle({})),
    Layer.provideMerge(Services.layer),
    Layer.provide(GitHubConfig.layerTest()),
    Layer.provide(Secrets.layerRandom),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(
      Config.layerTest({
        stateDir: `${folder}/state`,
        wikiDir: `${folder}/wiki`,
      }),
    ),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provide(BunServices.layer),
  );

  return clock === undefined
    ? server
    : server.pipe(Layer.provide(Layer.succeed(Clock.Clock, clock)));
};

export type ServerLayer = ReturnType<typeof serverLayer>;

/** Runs `effect` with the platform's files and processes. */
export const io = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

export const pause = (millis: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, millis));

/** Polls `look` until it gives something, or fails after `within` milliseconds. */
export const waitFor = async <A>(
  what: string,
  look: () => A | undefined | Promise<A | undefined>,
  within = 20_000,
) => {
  const end = Date.now() + within;

  for (;;) {
    const found = await look();

    if (found !== undefined) return found;

    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);

    await pause(50);
  }
};

/**
 * Starts `script` in a Bun process of its own, living as long as `scope`.
 * `env`, when given, is all the process sees of the environment.
 */
export const spawnBun = (
  scope: Scope.Closeable,
  script: string,
  args: ReadonlyArray<string>,
  env?: Record<string, string>,
) =>
  io(
    Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      spawner
        .spawn(
          ChildProcess.make(process.execPath, ["run", script, ...args], {
            stdout: "ignore",
            stderr: "ignore",
            ...(env !== undefined && { env, extendEnv: false }),
          }),
        )
        .pipe(Scope.provide(scope)),
    ),
  );
