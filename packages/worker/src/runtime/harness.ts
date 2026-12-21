/**
 * A worker over an in-memory link to the stand-in server in `simserver.ts`,
 * for the tests that need the whole runtime but not Tear's seeded actions: the
 * real `Runtime.layerOn` on a test clock, with the server's end of each link
 * made the way the channel route makes it. `settle` lets every fiber that can
 * run do so, and `tick` moves time a second at a time with the frames in
 * flight delivered between, as the Tear model does.
 */
import { BunServices } from "@effect/platform-bun";
import { WorkerRpcs } from "@upkeep/api/channel";
import { makeLinkServer, openLink } from "@upkeep/api/mux";
import { defineStep, type StepCall } from "@upkeep/api/steps";
import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Queue,
  Random,
  Redacted,
  Schedule,
  Scope,
} from "effect";
import { HttpClient } from "effect/http";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { Socket, SocketServer } from "effect/socket";
import { TestClock } from "effect/testing";
import { claimedRun, machineId } from "./fixtures.ts";
import * as Link from "./Link.ts";
import { layerOn, type StepServices } from "./Runtime.ts";
import { handlers, newSim, type Sim, SimRpcs } from "./simserver.ts";
import { registerSteps, type StepRegistry } from "./Steps.ts";
import { clockFrom, newNet, type Net, type Pair } from "./testing.ts";
import type { Worker } from "./Worker.ts";

export type WorkerClient = RpcClient.FromGroup<
  typeof WorkerRpcs,
  RpcClientError
>;

export interface Harness {
  readonly net: Net;
  readonly sim: Sim;
  readonly ctx: Context.Context<TestClock.TestClock | Worker>;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, TestClock.TestClock | Worker>,
  ) => Promise<Exit.Exit<A, E>>;
  readonly settle: () => Promise<void>;
  /** The server's client for the worker's current link, while there is one. */
  readonly server: () => WorkerClient | null;
  readonly tick: (seconds: number) => Promise<void>;
  readonly close: () => Promise<void>;
  /** Closes the worker's scope alone, as a SIGTERM does, leaving the stand-in server up. */
  readonly stopWorker: () => Promise<void>;
}

export const start = Date.parse("2026-03-10T12:00:00Z");

/** A run the stand-in server has ready to lease, as its model queues one. */
export const queueRun = (
  sim: Sim,
  id: string,
  steps: ReadonlyArray<StepCall>,
  /** The machine the run is placed on or pinned to, when it has one. */
  machine?: string,
) => {
  sim.runs.push({
    id,
    template: claimedRun({
      id,
      steps,
      leaseUntil: 0,
      holder: "worker-a",
      ...(machine !== undefined && { machine }),
    }),
    steps: steps.length,
    elsewhere: false,
    state: "queued",
    attempt: 0,
    until: 0,
    refused: false,
    finishKey: undefined,
    result: undefined,
  });
};

const noNetwork = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("The test has no network")),
);

/** The client for the link the stand-in server is serving now. */
interface Served {
  current: WorkerClient | null;
}

/** The server's end of one link, as the channel route makes it. */
const serveLink = (sim: Sim, pair: Pair, epoch: number, served: Served) =>
  Effect.scoped(
    Effect.gen(function* () {
      const link = yield* openLink(pair.server, "S");
      const { server, accept } = yield* makeLinkServer;
      let client: WorkerClient | undefined;

      const running = Effect.suspend(() =>
        client === undefined
          ? Effect.succeed(0)
          : client["worker.describe"]().pipe(
              Effect.map((described) => described.runs.length),
              Effect.orElseSucceed(() => 0),
            ),
      );

      yield* Layer.build(
        RpcServer.layer(SimRpcs).pipe(
          Layer.provide(RpcServer.layerProtocolSocketServer),
          Layer.provide(Layer.succeed(SocketServer.SocketServer, server)),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(handlers(sim, epoch, running)),
        ),
      );

      yield* accept(link);

      const protocol = yield* Layer.build(
        RpcClient.layerProtocolSocket({
          retryPolicy: Schedule.recurs(0),
          pingInterval: "5 seconds",
          onPingTimeout: pair.close,
        }).pipe(
          Layer.provide(Layer.succeed(Socket.Socket, link.calls)),
          Layer.provide(RpcSerialization.layerJson),
        ),
      );

      client = yield* RpcClient.make(WorkerRpcs).pipe(Effect.provide(protocol));

      served.current = client;

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (served.current === client) served.current = null;
        }),
      );

      yield* link.closed;
    }),
  );

/** A worker config in a temporary folder removed with the scope, whose checkouts live inside it. */
const configIn = (scope: Scope.Scope) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const folder = yield* fs.makeTempDirectoryScoped({
      prefix: "upkeep-runtime-",
    });

    const path = `${folder}/worker.json`;

    yield* fs.writeFileString(
      path,
      JSON.stringify({
        // No tools, so the worker never reaches this machine's OpenCode or Inbox.
        tools: [],
        checkouts: {
          mirrors: `${folder}/git`,
          worktrees: `${folder}/worktrees`,
        },
      }),
    );

    return path;
  }).pipe(Scope.provide(scope), Effect.provide(BunServices.layer));

/**
 * A registry with one stand-in step the tests never call, so the worker
 * offers a step and claims (with none it claims nothing), while `noop` and
 * every other step stay unregistered.
 */
export const offering = registerSteps([
  defineStep({
    id: "notifications",
    check: () => Effect.succeed([]),
    act: () =>
      Effect.succeed({
        outcome: "done",
        summary: "unused",
        findings: [],
        outputs: [],
        agent: false,
      }),
  }),
]);

/** The runtime over steps, dialling a server that holds the stand-in's state. */
export const startHarness = async <E>(
  steps: Layer.Layer<StepRegistry, E, StepServices>,
  setup: (sim: Sim) => void = () => undefined,
): Promise<Harness> => {
  const seed = "harness";
  const scope = Scope.makeUnsafe();
  // The worker's own scope, so a test can stop it while the server's end of
  // the link is still up, as a SIGTERM does
  const workerScope = Scope.forkUnsafe(scope);

  const seeded = <A, F>(effect: Effect.Effect<A, F>) =>
    Effect.runPromise(Random.withSeed(effect, seed));

  const clock = await seeded(Layer.buildWithScope(clockFrom(start), scope));
  const net = await Effect.runPromise(newNet);
  const config = await Effect.runPromise(configIn(scope));
  const served: Served = { current: null };

  const sim = newSim({
    lanes: 2,
    takesRuns: true,
    takesSessions: false,
    herdrHome: false,
  });

  setup(sim);

  const worker = layerOn(
    {
      machine: machineId("worker-a"),
      token: Redacted.make("test-token"),
      config,
      version: "9.9.9",
    },
    Link.layerDial(net.dial),
    steps,
  ).pipe(
    Layer.provide(noNetwork),
    Layer.provideMerge(Layer.succeedContext(clock)),
  );

  const ctx = await seeded(Layer.buildWithScope(worker, workerScope));

  const acceptor = Effect.gen(function* () {
    while (true) {
      const { pair, epoch } = yield* Queue.take(net.accepted);

      yield* Effect.forkIn(serveLink(sim, pair, epoch, served), scope);
    }
  });

  Effect.runFork(
    Random.withSeed(
      Effect.provide(Effect.forkIn(acceptor, scope), clock),
      seed,
    ),
  );

  const run = <A, F>(
    effect: Effect.Effect<A, F, TestClock.TestClock | Worker>,
  ) => Effect.runPromiseExit(Effect.provide(effect, ctx));

  const settle = async () => {
    for (let turn = 0; turn < 150; turn++) await run(Effect.yieldNow);
  };

  // A scope's finalizers can wait on the test clock (a worker closing says its
  // restart within a few seconds), so closing moves time on until they're done,
  // settling between seconds as `tick` does: with one turn a second, a hand-back
  // that needs a few round trips could see its own time-out first
  const closing = async (target: Scope.Closeable) => {
    let done = false;

    const closed = Effect.runPromise(Scope.close(target, Exit.void)).finally(
      () => {
        done = true;
      },
    );

    while (!done) {
      await run(TestClock.adjust(1_000));
      await settle();
    }

    await closed;
  };

  return {
    net,
    sim,
    ctx,
    run,
    settle,
    server: () => served.current,
    tick: async (seconds) => {
      for (let second = 0; second < seconds; second++) {
        await run(TestClock.adjust(1_000));
        await settle();
      }
    },
    close: () => closing(scope),
    stopWorker: () => closing(workerScope),
  };
};
