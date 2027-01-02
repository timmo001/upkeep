/**
 * What the local-host system suites share. Tear 0.4.0 carries a WebSocket's
 * URL between its hosts but not its headers, and a worker's token rides in
 * the upgrade's `authorization` header, so these suites run the server in
 * their own process, as the binary assembles it, and each worker as a Bun
 * process of its own over a real WebSocket.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import type { MachineId } from "@upkeep/api/ids";
import { Service as Machines } from "@upkeep/api/machines/Service";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import type { FakeOpenCode } from "@upkeep/opencode-client/testing";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Path,
  Layer,
  Scope,
  Stream,
} from "effect";
import { HttpClientRequest } from "effect/http";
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

/**
 * A clock at real time plus an offset the suite moves. A sleep ends when the
 * moved time reaches its end, so a move wakes every sleep it carries past.
 */
export const movableClock = (start: number) => {
  let offset = start;
  const armed = new Set<() => void>();
  const now = () => Date.now() + offset;
  const nanos = () => BigInt(now()) * 1_000_000n;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
    monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const end = now() + Duration.toMillis(duration);
        let timer: ReturnType<typeof setTimeout> | undefined;

        const arm = () => {
          clearTimeout(timer);

          const left = end - now();

          if (left <= 0) {
            armed.delete(arm);
            resume(Effect.void);

            return;
          }

          timer = setTimeout(arm, Math.min(left, 2 ** 31 - 1));
        };

        armed.add(arm);
        arm();

        return Effect.sync(() => {
          clearTimeout(timer);
          armed.delete(arm);
        });
      }),
  };

  return {
    clock,
    now,
    advance: (millis: number) => {
      offset += millis;

      for (const each of armed) each();
    },
  };
};

export type MovableClock = ReturnType<typeof movableClock>;

/** W2's OpenCode stand-in, served over real HTTP. */
export interface ServedOpenCode {
  readonly fake: FakeOpenCode;
  readonly server: ReturnType<typeof Bun.serve>;
}

const methods = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

/** W2's OpenCode stand-in behind a real HTTP server, so a worker process reaches it as it would OpenCode. */
export const serveOpenCode = (fake: FakeOpenCode): ServedOpenCode => ({
  fake,
  server: Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // An event stream stays open for as long as the worker follows it
    idleTimeout: 0,
    fetch: async (incoming) => {
      const method = methods.find((each) => each === incoming.method) ?? "GET";
      const body = new Uint8Array(await incoming.arrayBuffer());

      const bare = HttpClientRequest.make(method)(incoming.url).pipe(
        HttpClientRequest.setHeaders(Object.fromEntries(incoming.headers)),
      );

      const request =
        body.length === 0
          ? bare
          : HttpClientRequest.bodyUint8Array(
              bare,
              body,
              incoming.headers.get("content-type") ?? "application/json",
            );

      const exit = await Effect.runPromiseExit(fake.client.execute(request));

      if (Exit.isFailure(exit)) return new Response(null, { status: 503 });

      const response = exit.value;
      const empty = response.status === 204 || response.status === 304;
      const headers = { ...response.headers };

      // Only the event stream stays open; anything else, an empty answer
      // included, is passed on whole.
      if (empty)
        return new Response(null, { status: response.status, headers });

      if (headers["content-type"]?.startsWith("text/event-stream") === true)
        return new Response(Stream.toReadableStream(response.stream), {
          status: response.status,
          headers,
        });

      const bytes = await Effect.runPromise(
        response.arrayBuffer.pipe(
          Effect.orElseSucceed(() => new ArrayBuffer(0)),
        ),
      );

      return new Response(bytes.byteLength === 0 ? null : bytes, {
        status: response.status,
        headers,
      });
    },
  }),
});

/** Runs `effect` with the platform's files and processes. */
export const io = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

/**
 * Room on `machine` for every start a trial makes: a start counts against its
 * machine for 30 seconds, and a named machine only takes one while it has room.
 */
export const roomOn = (machine: MachineId) =>
  Effect.flatMap(Machines, (machines) =>
    machines.setPlacement({
      machine,
      placement: {
        lanes: 50,
        takesRuns: true,
        takesSessions: true,
        herdrHome: false,
      },
    }),
  );

/**
 * Removes a trial's folder, first making writable the read-only `.opencode` a
 * run leaves in its worktree.
 */
export const removeTrial = (folder: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;

    yield* spawner.exitCode(ChildProcess.make("chmod", ["-R", "u+w", folder]));
    yield* fs.remove(folder, { recursive: true });
  });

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
