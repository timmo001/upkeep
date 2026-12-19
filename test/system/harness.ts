/**
 * The system harness: Tear process hosts for the server and two workers,
 * running their production layers with Tear's HTTP, clock, randomness and
 * fiber order in place of Bun's, and the stand-ins for everything outside
 * Upkeep, each speaking the real service's protocol, so a suite answers
 * every call the system makes:
 *
 * - `opencode`: an OpenCode server's HTTP API (sessions, messages, events).
 * - `github`: GitHub's REST and GraphQL API, for App tokens and reads.
 * - `events`: the events queue's HTTP pull consumer the server pulls
 *   GitHub's webhooks from.
 * - `inbox`: a machine's Plannotator Inbox door.
 * - `shell`: Tear's spawn service, which answers the workers' subprocesses
 *   (`gh`, `git`, `plannotator`) with `reply.shellExit` and its kin.
 *
 * A suite is a `*.system.ts` beside this file, run alone with `mise run
 * test:tear:system <area>`. It names `hosts`, `services` and `links` from
 * here, seeds the server's store through `serverHost({ seed })`, and drives
 * the system through the hosts' actions and the stand-ins' replies.
 */
import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { effect, effectHost } from "@anomaly/tear/host/effect";
import { MachineId } from "@upkeep/api/ids";
import * as Host from "@upkeep/server/host/Host";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Services from "@upkeep/server/host/services";
import { baseline, generation } from "@upkeep/server/store/baseline";
import * as Config from "@upkeep/server/store/Config";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { seedWorker } from "@upkeep/server/tokens/testing";
import * as Link from "@upkeep/worker/runtime/Link";
import * as Runtime from "@upkeep/worker/runtime/Runtime";
import * as Registry from "@upkeep/worker/steps/registry";
import { Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { Socket } from "effect/socket";
import type { SqlClient, SqlError } from "effect/sql";

/** The stand-ins every suite declares. */
export const services = ["opencode", "github", "events", "inbox", "shell"];

/** The two workers' node names in a trial. */
export const machines = ["workerA", "workerB"] as const;

export type Machine = (typeof machines)[number];

/** The machine name each worker connects as, which its token names. */
export const machineId = (machine: Machine): MachineId =>
  Schema.decodeSync(MachineId)(machine === "workerA" ? "worker-a" : "worker-b");

/** The secret of each worker's token, which the server is seeded with. */
const secretOf = (machine: Machine) => `upk_${machineId(machine)}-secret`;

/** Who may call whom: the server reaches GitHub and the events queue; workers reach everything else. */
export const links = {
  server: ["github", "events"],
  workerA: ["server", "opencode", "github", "inbox", "shell"],
  workerB: ["server", "opencode", "github", "inbox", "shell"],
};

export const ServerSnapshot = Schema.Struct({
  /** The store's generation marker, set by the baseline. */
  generation: Schema.NullOr(Schema.String),
});

export type ServerSnapshot = typeof ServerSnapshot.Type;

/** A suite's view of the server's snapshot, which Tear hands back untyped. */
export const decodeServer = Schema.decodeUnknownSync(ServerSnapshot);

export interface ServerOptions {
  /** Rows a suite starts from, written after the baseline and the services' own seeds, such as the seven coordinators. */
  readonly seed?: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
  /** A built dashboard's folder to serve; none by default, as only the browser suites load the page. */
  readonly dashboard?: string;
}

/**
 * The server: the host's routes on Tear's HTTP server, with the services
 * behind them, over a store in the trial's data folder that the baseline set
 * up and the suite seeded. Token secrets and pairing codes come from Tear's
 * `Random`, so a trial replays.
 */
export const serverHost = (options: ServerOptions = {}) =>
  effectHost({
    name: "server",
    runtime: effect({ patchBuiltins: true }),
    layer: (tear) => {
      const store = Layer.effectDiscard(baseline).pipe(
        Layer.provideMerge(
          SqliteClient.layer({ filename: `${tear.dataDir}/server.db` }),
        ),
      );

      const config = Config.layerTest({
        stateDir: tear.dataDir,
        wikiDir: `${tear.dataDir}/wiki`,
      });

      const seeded = Layer.effectDiscard(
        Effect.forEach(machines, (machine) =>
          seedWorker({
            machine: machineId(machine),
            secret: secretOf(machine),
          }),
        ).pipe(Effect.andThen(options.seed ?? Effect.void)),
      );

      const dashboard =
        options.dashboard === undefined
          ? DashboardFiles.fromBundle({})
          : DashboardFiles.fromDirectory(options.dashboard);

      return Layer.mergeAll(
        Host.layer.pipe(Layer.provide(dashboard)),
        seeded,
      ).pipe(
        Layer.provide(tear.httpServer),
        Layer.provideMerge(Services.layer),
        Layer.provide(GitHubConfig.layerTest()),
        Layer.provide(Secrets.layerRandom),
        Layer.provide(config),
        Layer.provideMerge(store),
        Layer.provide(BunServices.layer),
        Layer.provideMerge(tear.runtime),
      );
    },
    observe: () =>
      Effect.map(generation, (marker): ServerSnapshot => ({
        generation: marker ?? null,
      })),
  });

export interface WorkerSnapshot {
  readonly machine: Machine;
}

/**
 * Tear 0.4.0's Effect hosts carry HTTP but no WebSockets, so a worker's dial
 * fails as an unreachable server's would, rather than leave the trial. The
 * worker package's `Runtime.test.ts` covers the hello over a real socket.
 */
const noWebSockets = Layer.succeed(Socket.WebSocketConstructor, () => {
  throw new Error("Tear's Effect hosts carry no WebSockets yet");
});

/**
 * A worker on `machine`, dialling the server's channel with its seeded token,
 * over a config in its data folder that keeps its checkouts there too.
 */
export const workerHost = (machine: Machine) =>
  effectHost({
    name: machine,
    runtime: effect({ patchBuiltins: true }),
    layer: (tear) =>
      Layer.unwrap(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = `${tear.dataDir}/worker.json`;

          yield* fs.writeFileString(
            config,
            // No tools: a worker here never reaches the machine's own
            // OpenCode or Inbox, only the stand-ins.
            JSON.stringify({
              tools: [],
              checkouts: {
                mirrors: `${tear.dataDir}/git`,
                worktrees: `${tear.dataDir}/worktrees`,
              },
            }),
          );

          return Runtime.layerOn(
            {
              machine: machineId(machine),
              token: Redacted.make(secretOf(machine)),
              config,
            },
            Link.layer({
              server: tear.urls["server"] ?? "",
              token: Redacted.make(secretOf(machine)),
            }).pipe(Layer.provide(noWebSockets)),
            Registry.layer,
          );
        }),
      ).pipe(
        Layer.provide(tear.httpClient),
        Layer.provide(BunServices.layer),
        Layer.provideMerge(tear.runtime),
      ),
    observe: () => Effect.succeed<WorkerSnapshot>({ machine }),
  });

/** The whole system: the server and both workers, keyed by their node names. */
export const hosts = (options: ServerOptions = {}) => ({
  server: serverHost(options),
  workerA: workerHost("workerA"),
  workerB: workerHost("workerB"),
});
