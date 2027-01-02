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
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { effect, effectHost } from "@anomaly/tear/host/effect";
import { MachineId } from "@upkeep/api/ids";
import { rpcPath } from "@upkeep/api/protocol";
import * as Host from "@upkeep/server/host/Host";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Services from "@upkeep/server/host/services";
import { type Output, stub } from "@upkeep/server/repositories/testing";
import { baseline, generation } from "@upkeep/server/store/baseline";
import * as Config from "@upkeep/server/store/Config";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { seedToken } from "@upkeep/server/tokens/testing";
import * as Link from "@upkeep/worker/runtime/Link";
import * as Runtime from "@upkeep/worker/runtime/Runtime";
import * as Registry from "@upkeep/worker/steps/registry";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Redacted,
  Ref,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import type { SqlClient } from "effect/sql";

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

/** The secret of the dashboard's token, which the server is seeded with and the browser suites' page holds. */
export const dashboardSecret = "upk_dashboard-secret";

/**
 * The server's machine connections, for a suite that registers a stand-in
 * worker on it in process, as a worker's hello would. The dashboard's
 * suites reach it here: the dashboard can't depend on the server, which
 * serves it.
 */
export { Connections } from "@upkeep/server/machines/Connections";

/** The files of a chat, for a suite that seeds a reply's. */
export { Files } from "@upkeep/server/requests/Files";

export type { WorkerClient } from "@upkeep/server/machines/Channel";

/** Who may call whom: the server reaches GitHub and the events queue; workers reach everything else. */
export const links = {
  server: ["github", "events"],
  workerA: ["server", "opencode", "github", "inbox", "shell"],
  workerB: ["server", "opencode", "github", "inbox", "shell"],
};

export const ServerSnapshot = Schema.Struct({
  /** The store's generation marker, set by the baseline. */
  generation: Schema.NullOr(Schema.String),
  /** What the suite's own `observe` read from the services, if it has one. */
  view: Schema.optionalKey(Schema.Unknown),
});

export type ServerSnapshot = typeof ServerSnapshot.Type;

/** A suite's view of the server's snapshot, which Tear hands back untyped. */
export const decodeServer = Schema.decodeUnknownSync(ServerSnapshot);

/** The services a seed, action or view runs on, with the store under them. */
export type ServerServices =
  SqlClient.SqlClient | Layer.Success<typeof Services.layer>;

/**
 * What `dot repo list --json` prints in a trial, invented: one repository is
 * named as a coordinator is (`Upkeep`), one isn't (`[XX] Thing`); a suite
 * seeds sessions in these folders, or elsewhere for none. Neither folder
 * exists, so neither has a logo.
 */
const dotList = JSON.stringify([
  { name: "Upkeep", path: "/work/upkeep", github: "acme/upkeep", aliases: [] },
  {
    name: "[XX] Thing",
    path: "/work/xx/thing",
    github: "acme/thing",
    aliases: ["xt"],
  },
]);

/**
 * The stand-in for `dot` under the server's spawner, as Tear's clock refuses
 * a real process. Anything else is still spawned, and so still refused.
 */
const dotStandIn = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;

    const dot = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.provide(
        stub(
          yield* Ref.make<Output>({ stdout: dotList, code: 0 }),
          yield* Ref.make(0),
        ),
      ),
    );

    return ChildProcessSpawner.make((command) =>
      Predicate.isTagged(command, "StandardCommand") &&
      command.command === "dot"
        ? dot.spawn(command)
        : real.spawn(command),
    );
  }),
);

export interface ServerOptions<S = never> {
  /**
   * Rows a suite starts from, written after the baseline and the services'
   * own seeds, such as the seven coordinators: through the real services'
   * `layerSql` (`Held.hold`, `Work.create`, `Sessions.start`), or straight
   * into the store where no service writes what the suite needs.
   */
  readonly seed?: Effect.Effect<void, unknown, ServerServices>;
  /**
   * The suite's server actions (`{ server: action }`), run on the same
   * services mid-trial, such as an answer from the session side or a run
   * finishing, so a suite sees the change reach it the way it would live.
   */
  readonly act?: (action: S) => Effect.Effect<unknown, unknown, ServerServices>;
  /** What the suite reads from the services at each step, as the snapshot's `view`. */
  readonly observe?: Effect.Effect<unknown, unknown, ServerServices>;
  /** A built dashboard's folder to serve; none by default, as only the browser suites load the page. */
  readonly dashboard?: string;
}

/**
 * The server: the host's routes on Tear's HTTP server, with the services
 * behind them, over a store in the trial's data folder that the baseline set
 * up and the suite seeded, with a token for each worker and one for the
 * dashboard. Pairing codes come from Tear's `Random`, so a trial replays.
 */
export const serverHost = <S = never>(options: ServerOptions<S> = {}) =>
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
          seedToken({
            scope: "worker",
            machine: machineId(machine),
            secret: secretOf(machine),
          }),
        ).pipe(
          Effect.andThen(
            seedToken({ scope: "dashboard", secret: dashboardSecret }),
          ),
          Effect.andThen(options.seed ?? Effect.void),
          Effect.orDie,
        ),
      );

      const dashboard =
        options.dashboard === undefined
          ? DashboardFiles.fromBundle({})
          : DashboardFiles.fromDirectory(options.dashboard);

      return Layer.mergeAll(
        Host.layer.pipe(Layer.provide(dashboard)),
        seeded,
      ).pipe(
        Layer.provide(streamingServer(tear.httpServer)),
        Layer.provideMerge(Services.layer),
        Layer.provide(GitHubConfig.layerTest()),
        Layer.provide(Secrets.layerRandom),
        Layer.provide(config),
        Layer.provideMerge(store),
        Layer.provide(dotStandIn),
        Layer.provide(BunServices.layer),
        Layer.provideMerge(tear.runtime),
      );
    },
    act: (action: S) => (options.act ?? noAction)(action),
    observe: () =>
      Effect.gen(function* () {
        const marker = yield* generation;

        const view =
          options.observe === undefined ? undefined : yield* options.observe;

        return {
          generation: marker ?? null,
          ...(view !== undefined && { view }),
        } satisfies ServerSnapshot;
      }),
  });

const noAction = () => Effect.void;

/**
 * Tear 0.4.0 carries an HTTP response as a stream only when it's labelled
 * `text/event-stream`; anything else it reads whole before the server can go
 * quiet, so an RPC stream such as `held.changes` (Effect RPC labels it
 * `application/x-ndjson`, and answers only once its first item exists) hung
 * the server host the first time a change was published. Here, and only
 * here, every RPC call is answered at once with an event stream whose body
 * is the real answer's bytes as they come: the same bytes, and the RPC
 * client reads a framed answer as a stream either way, never the label.
 */
const bytesOf = (response: HttpServerResponse.HttpServerResponse) =>
  Predicate.isTagged(response.body, "Stream")
    ? response.body.stream
    : Predicate.isTagged(response.body, "Uint8Array")
      ? Stream.make(response.body.body)
      : Stream.empty;

const answeredAtOnce = <E>(
  app: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    if (request.method !== "POST" || !request.url.startsWith(rpcPath))
      return yield* app;

    const context = yield* Effect.context<
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >();

    return HttpServerResponse.stream(
      Stream.unwrap(Effect.map(Effect.provideContext(app, context), bytesOf)),
      { contentType: "text/event-stream" },
    );
  });

/** Tear's HTTP server, answering every RPC call at once as an event stream. */
const streamingServer = (tearServer: Layer.Layer<HttpServer.HttpServer>) =>
  Layer.merge(
    Layer.effect(
      HttpServer.HttpServer,
      Effect.map(HttpServer.HttpServer, (inner) =>
        HttpServer.make({
          address: inner.address,
          serve: (app, middleware) =>
            middleware === undefined
              ? inner.serve(answeredAtOnce(app))
              : inner.serve(answeredAtOnce(app), middleware),
        }),
      ),
    ).pipe(Layer.provide(tearServer)),
    // Not `HttpServer.layerServices`, whose file system finds nothing, so no
    // stored file could be sent back
    BunHttpServer.layerHttpServices,
  );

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
              reportLoad: false,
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
        // A home of its own, where the worker puts its pop-ups
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ HOME: tear.dataDir }),
          ),
        ),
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
