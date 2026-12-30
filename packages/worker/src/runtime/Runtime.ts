/**
 * The worker's runtime: the one WebSocket it dials out to the server at
 * `channelPath`, sending its token in `authHeader` on the upgrade, then the
 * hello with its machine and protocol, claims onto its lanes, leases, retry,
 * and the log of each run, with Effect RPC both ways over the multiplexer in
 * `@upkeep/api/mux`. The CLI's `upkeep worker` and the system harness start
 * it. It's built from the files beside it:
 *
 * - `Link`, `Server`: the socket, and `ServerRpcs` called over it.
 * - `Hello`, `Lanes`, `Executor`: the hello, the claim loop, one run's steps.
 * - `Handlers`: what the server asks of this machine (`WorkerRpcs`).
 * - `Ports`: the session runner and Inbox door. Where `opencode` is among the
 *   machine's tools, W2's runners over its OpenCode and their relay; where
 *   `plannotator` is, W2's door and its reply watcher. Elsewhere each port's
 *   default says it's absent.
 * - W4's `Checkouts`, from the config's `checkouts` section, with git
 *   signed by `GitHubAccess`'s tokens.
 * - The session mover (`moves/Mover.ts`), over this machine's OpenCode and
 *   the checkouts' mirrors, where `opencode` is a tool; elsewhere its default
 *   says a move can't pack or land anything here.
 * - The session copies (`moves/Snapshotter.ts`), there too when there's a
 *   server URL to send them to.
 * - W3's `AgentRun` for the agent steps, over the same OpenCode client as the
 *   runners where `opencode` is a tool; elsewhere one that says it can't.
 * - W3's `CheckRunner` on every worker, for steps that run a repository's
 *   checks (`ci`, `drift`): it needs only the server's Checks, git and the
 *   shell.
 * - The OpenCode client for steps that read this machine's OpenCode
 *   (`model-check`), where `opencode` is a tool; elsewhere one that fails
 *   every call, so a worker without it never reaches this machine's.
 * - `layerWith` takes a step registry; `layer` uses the worker's own, the
 *   integrator's `steps/registry.ts`, built with `registerSteps`.
 *
 * It needs only an `HttpClient` (for GitHub); the platform's files, processes
 * and WebSocket are provided here.
 */
import type { MachineId } from "@upkeep/api/ids";
import { WorkerRpcs } from "@upkeep/api/channel";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { BunServices, BunSocket } from "@effect/platform-bun";
import {
  Effect,
  type FileSystem,
  Layer,
  type Path,
  type Redacted,
} from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { RpcServer } from "effect/rpc";
import * as RunSettings from "../agents/run/RunSettings.ts";
import * as AgentRun from "../agents/run/AgentRun.ts";
import * as CheckRunner from "../agents/run/Checks.ts";
import * as OpenCodeAccess from "../agents/run/OpenCodeAccess.ts";
import * as Outages from "../agents/run/Outages.ts";
import * as Attachments from "../agents/runners/Attachments.ts";
import * as Herdr from "../agents/runners/Herdr.ts";
import * as RunsServer from "../agents/runners/RunsServer.ts";
import * as Runners from "../agents/runners/Runners.ts";
import * as Media from "../agents/runners/Media.ts";
import * as RunnersWatcher from "../agents/runners/Watcher.ts";
import * as Checkouts from "../checkouts/Checkouts.ts";
import * as Recorded from "../checkouts/Recorded.ts";
import { CheckoutsConfig } from "../checkouts/Config.ts";
import * as InboxDoor from "../door/Door.ts";
import * as DoorWatcher from "../door/Watcher.ts";
import * as SessionMovers from "../moves/Mover.ts";
import * as Snapshotter from "../moves/Snapshotter.ts";
import * as Cutoff from "../cutoff/Cutoff.ts";
import * as Guard from "../cutoff/Guard.ts";
import * as Transfers from "../moves/Transfer.ts";
import * as Registry from "../steps/registry.ts";
import { WorkerConfig, layer as configLayer } from "./Config.ts";
import { layer as executorLayer } from "./Executor.ts";
import * as GitHub from "./GitHub.ts";
import { layer as handlersLayer } from "./Handlers.ts";
import { Identity, layer as helloLayer, toolsOf } from "./Hello.ts";
import { layer as lanesLayer } from "./Lanes.ts";
import { layer as loadLayer } from "./Load.ts";
import * as Link from "./Link.ts";
import { Door, SessionMover, SessionRunner } from "./Ports.ts";
import { layer as runLogLayer, RunLog } from "./RunLog.ts";
import {
  layerClient,
  layerServerServices,
  type ServerServices,
} from "./Server.ts";
import { layer as stepStateLayer, StepState } from "./StepState.ts";
import { StepRegistry } from "./Steps.ts";
import { layer as trackedLayer, Tracked } from "./Tracked.ts";
import { version } from "./version.ts";
import { Worker, layer as workerLayer } from "./Worker.ts";

/** Whether this worker tells the server it keeps its side of a handover, and so stops its sessions when cut off. */
const reportsHandover = true;

export interface Options {
  /** The server's base URL, such as `https://upkeep.example`. */
  readonly server: string;
  /** This machine's name, as its token names it. */
  readonly machine: MachineId;
  /** The worker token this machine was paired with. */
  readonly token: Redacted.Redacted;
  /** A config file path, instead of `upkeep/worker.json` under the XDG config directory. */
  readonly config?: string;
  /** What the hello says this worker runs, instead of the build's version. */
  readonly version?: string;
  /** Whether to tell the server how loaded this machine is, on unless false: a machine that doesn't is never held back. */
  readonly reportLoad?: boolean;
}

/** What a registered step can use beyond its own run: the server, GitHub, its cursors, the repositories and their checkouts, agent runs and checks, this machine's OpenCode, HTTP, and the machine's files and processes. */
export type StepServices =
  | ServerServices
  | RunLog
  | WorkerConfig
  | StepState
  | Tracked
  | GitHub.GitHubAccess
  | Checkouts.Checkouts
  | AgentRun.AgentRun
  | CheckRunner.CheckRunner
  | OpenCode
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | SessionRunner
  | Door;

/**
 * The runtime over any link: the real WebSocket's, or a test's in-memory one.
 * With the server's URL a move's pack goes over HTTP to it; without, a move
 * can't send one.
 */
export const layerOn = <E, EL>(
  options: Omit<Options, "server"> & { readonly server?: string },
  link: Layer.Layer<Link.Link, EL>,
  steps: Layer.Layer<StepRegistry, E, StepServices>,
) => {
  const identity = Layer.succeed(
    Identity,
    Identity.of({
      machine: options.machine,
      version: options.version ?? version,
    }),
  );

  const config = configLayer({
    token: options.token,
    config: options.config,
  });

  const wire = Link.layerProtocol.pipe(Layer.provideMerge(link));

  const server = Layer.mergeAll(layerClient, layerServerServices).pipe(
    Layer.provideMerge(wire),
  );

  // Below everything that nudges, delivers or observes, which wait on it
  const guardLayer = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      return tools.includes("opencode")
        ? Guard.layer({ enabled: reportsHandover })
        : Guard.layerNone;
    }),
  ).pipe(Layer.provide(config));

  const parts = Layer.mergeAll(
    identity,
    config,
    runLogLayer,
    workerLayer,
    guardLayer,
  );

  const base = Layer.merge(server, parts);

  const runsRegistration = Effect.gen(function* () {
    const worker = yield* WorkerConfig;
    const runners = yield* worker.section("runners", Herdr.RunnersConfig);

    return runners.runsServer?.registration;
  });

  // The client what starts and follows runs' agents uses: with a runs server,
  // each call about a session goes to the server it belongs to
  const runsClient = Layer.unwrap(
    Effect.gen(function* () {
      const registration = yield* runsRegistration;

      return registration === undefined
        ? RunSettings.layer
        : RunsServer.layerCovered(registration);
    }),
  );

  const runsServer = Layer.unwrap(
    Effect.gen(function* () {
      const registration = yield* runsRegistration;

      return registration === undefined
        ? Layer.empty
        : RunsServer.layerRunsServer(registration);
    }),
  );

  // The runners need this machine's OpenCode and the door its Plannotator
  // Inbox: each runs, with its watcher, only where the tool is.
  const ports = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      const runner = tools.includes("opencode")
        ? Layer.mergeAll(
            Runners.layer.pipe(
              Layer.provide(runsClient),
              Layer.provide(runsServer),
            ),
            Layer.mergeAll(
              RunnersWatcher.layer.pipe(Layer.provide(runsServer)),
              options.server === undefined
                ? Layer.empty
                : Media.layer({
                    server: options.server,
                    token: options.token,
                  }),
            ).pipe(Layer.provide(RunSettings.layer)),
          ).pipe(
            Layer.provide(
              options.server === undefined
                ? Attachments.layerNone
                : Attachments.layer({
                    server: options.server,
                    token: options.token,
                  }),
            ),
          )
        : SessionRunner.layerNone;

      const door = tools.includes("plannotator")
        ? Layer.merge(InboxDoor.layer, DoorWatcher.layer)
        : Door.layerNone;

      return Layer.mergeAll(runner, door);
    }),
  ).pipe(Layer.provideMerge(base));

  // Steps that read this machine's OpenCode (`model-check`) get its client
  // only where it's a tool; elsewhere every call says there's none.
  const openCode = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      return tools.includes("opencode")
        ? RunSettings.layer
        : OpenCode.layerNone;
    }),
  );

  const services = Layer.mergeAll(
    stepStateLayer,
    trackedLayer,
    CheckRunner.layer,
    openCode,
    GitHub.layer.pipe(Layer.provide(GitHub.layerGh)),
  ).pipe(Layer.provideMerge(ports));

  const checkouts = Recorded.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const worker = yield* WorkerConfig;

          return Checkouts.layer(
            yield* worker.section("checkouts", CheckoutsConfig),
          );
        }),
      ).pipe(Layer.provide(GitHub.layerGitAuth)),
    ),
    Layer.provideMerge(services),
  );

  // Agent runs need this machine's OpenCode, the same client the runners
  // use; elsewhere the server never places an agent step here.
  const agents = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      return tools.includes("opencode")
        ? AgentRun.layer.pipe(
            Layer.provide(Outages.layer),
            Layer.provide(OpenCodeAccess.layer),
            Layer.provide(runsClient),
            Layer.provide(runsServer),
          )
        : AgentRun.layerNone;
    }),
  ).pipe(Layer.provideMerge(checkouts));

  // A move packs and lands sessions through this machine's OpenCode and its
  // checkouts' mirrors, so it sits above both.
  const movers = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      return tools.includes("opencode")
        ? SessionMovers.layer.pipe(
            Layer.provide(RunSettings.layer),
            Layer.provide(
              options.server === undefined
                ? Transfers.layerNone
                : Transfers.layer({
                    server: options.server,
                    token: options.token,
                  }),
            ),
          )
        : SessionMover.layerNone;
    }),
  ).pipe(Layer.provideMerge(agents));

  // The server's copies of this machine's sessions, with the same client
  // and checkouts a move packs through
  const copies = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      return tools.includes("opencode") && options.server !== undefined
        ? Snapshotter.layer.pipe(
            Layer.provide(OpenCode.layer),
            Layer.provide(
              Transfers.layer({
                server: options.server,
                token: options.token,
              }),
            ),
          )
        : Layer.empty;
    }),
  );

  // Stops the sessions that could be handed over once the server is lost
  const cutoff = Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* toolsOf(yield* WorkerConfig);

      return tools.includes("opencode")
        ? Cutoff.layer.pipe(Layer.provide(OpenCode.layer))
        : Cutoff.layerNone;
    }),
  );

  const everything = RpcServer.layer(WorkerRpcs).pipe(
    Layer.provide(Link.layerServe),
    Layer.provideMerge(handlersLayer),
    Layer.provideMerge(cutoff),
    Layer.provideMerge(lanesLayer),
    Layer.provideMerge(copies),
    Layer.provideMerge(options.reportLoad === false ? Layer.empty : loadLayer),
    Layer.provideMerge(executorLayer),
    Layer.provideMerge(helloLayer),
    Layer.provideMerge(steps),
    Layer.provideMerge(movers),
  );

  return Layer.effect(
    Worker,
    Effect.gen(function* () {
      return yield* Worker;
    }),
  ).pipe(Layer.provide(everything), Layer.provide(BunServices.layer));
};

export const layerWith = <E>(
  options: Options,
  steps: Layer.Layer<StepRegistry, E, StepServices>,
) =>
  layerOn(
    options,
    Link.layer({ server: options.server, token: options.token }).pipe(
      Layer.provide(BunSocket.layerWebSocketConstructor),
    ),
    steps,
  );

export const layer = (options: Options) => layerWith(options, Registry.layer);
