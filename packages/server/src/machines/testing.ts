/**
 * What the Machines tests and Tear model share: a small RPC group standing
 * in for what a worker calls (the real `machines.hello` plus a few test
 * tags), the real `layerSql` over a real in-memory store with the real Log
 * and Infra, in-memory socket pairs that behave like a link (a closed one
 * fails its writes), and a stand-in worker end that speaks the real mux and a
 * small part of `WorkerRpcs`. W1 builds the real worker end.
 */
import { CurrentCaller, Authenticated } from "@upkeep/api/auth";
import {
  Described,
  LogLine,
  NotRunningHere,
  WorkerRpcs,
} from "@upkeep/api/channel";
import { MachineId, RunId } from "@upkeep/api/ids";
import type { Hello } from "@upkeep/api/machines/Schema";
import { Rpcs as MachinesRpcs } from "@upkeep/api/machines/Rpc";
import { makeLinkServer, openLink, type Link } from "@upkeep/api/mux";
import { protocol } from "@upkeep/api/protocol";
import {
  Deferred,
  Effect,
  Layer,
  Queue,
  Schedule,
  Schema,
  Stream,
  type Scope,
} from "effect";
import {
  Rpc,
  RpcClient,
  type RpcClientError,
  RpcGroup,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { layerMemory } from "../settings/testing.ts";
import * as Authenticate from "../tokens/Authenticated.ts";
import { Channel } from "./Channel.ts";
import {
  hello as helloHandler,
  reportLoad as reportLoadHandler,
} from "./Handlers.ts";
import { layerChannel, layerService } from "./Sql.ts";

export const machineId = Schema.decodeUnknownSync(MachineId);
export const runId = Schema.decodeUnknownSync(RunId);

/** What a worker calls on the server, as far as these tests go. */
export class TestRpcs extends RpcGroup.make(
  Rpc.make("test.whoami", {
    payload: Schema.Struct({ text: Schema.String }),
    success: Schema.String,
  }),
  Rpc.make("test.count", {
    payload: Schema.Struct({ n: Schema.Int }),
    success: Schema.Int,
    stream: true,
  }),
  Rpc.make("test.hang"),
)
  .merge(
    MachinesRpcs.omit(
      "machines.list",
      "machines.get",
      "machines.setPlacement",
      "machines.setName",
      "machines.place",
      "machines.forget",
      "machines.changes",
    ),
  )
  .middleware(Authenticated) {}

export interface ServerHooks {
  /** Opened when `test.hang` starts. */
  readonly hung: Deferred.Deferred<void>;
  /** Opened when `test.hang` is interrupted, because its link dropped. */
  readonly interrupted: Deferred.Deferred<void>;
}

export const serverHooks = Effect.gen(function* () {
  return {
    hung: yield* Deferred.make<void>(),
    interrupted: yield* Deferred.make<void>(),
  } satisfies ServerHooks;
});

/** The server's handlers for `TestRpcs`: `hello` is the real handler. */
export const handlers = (hooks: ServerHooks) =>
  TestRpcs.toLayer(
    Effect.gen(function* () {
      const hello = yield* helloHandler;
      const reportLoad = yield* reportLoadHandler;

      return TestRpcs.of({
        "test.whoami": ({ text }) =>
          Effect.gen(function* () {
            const caller = yield* CurrentCaller;

            return `${caller.machine}:${text}`;
          }),
        "test.count": ({ n }) => Stream.range(1, n),
        "test.hang": () =>
          Deferred.succeed(hooks.hung, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(hooks.interrupted, undefined),
            ),
          ),
        "machines.hello": hello,
        "machines.reportLoad": reportLoad,
      });
    }),
  );

/**
 * Machines and Channel over a real in-memory store, the real Log and Infra,
 * with the handlers each connection serves `TestRpcs` with. The service layer
 * is shared with the handlers' own `Machines.Service`, as in production.
 */
export const layer = (hooks: ServerHooks) =>
  Layer.mergeAll(layerChannel, handlers(hooks), Authenticate.layer).pipe(
    Layer.provideMerge(layerService),
    Layer.provideMerge(layerMemory),
  );

const text = (frame: Uint8Array | string) =>
  frame instanceof Uint8Array ? new TextDecoder().decode(frame) : frame;

const closedError = () =>
  new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code: 1006, closeReason: "closed" }),
  });

/**
 * Two ends of an in-memory connection. Closing either end, or its scope
 * ending, fails both ends' reads, and a write after that fails as a real
 * socket's would.
 */
export const memoryPair = Effect.gen(function* () {
  const toServer = yield* Queue.make<string, Socket.SocketError>();
  const toWorker = yield* Queue.make<string, Socket.SocketError>();
  let open = true;

  const close = Effect.suspend(() => {
    if (!open) return Effect.void;

    open = false;

    return Queue.fail(toServer, closedError()).pipe(
      Effect.andThen(Queue.fail(toWorker, closedError())),
      Effect.asVoid,
    );
  });

  const end = (
    inbox: Queue.Queue<string, Socket.SocketError>,
    peer: Queue.Queue<string, Socket.SocketError>,
  ) => {
    const send = (frame: string) =>
      open
        ? Effect.sync(() => {
            Queue.offerUnsafe(peer, frame);
          })
        : Effect.fail(closedError());

    return Socket.make({
      reader: Effect.succeed({
        pull: Queue.takeAll(inbox),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({
        write: (chunk) =>
          Socket.isCloseEvent(chunk) ? close : send(text(chunk)),
        writeAll: (chunks) =>
          Effect.forEach(chunks, (chunk) => send(text(chunk)), {
            discard: true,
          }),
      }),
    });
  };

  return {
    server: end(toServer, toWorker),
    worker: end(toWorker, toServer),
    close,
  };
});

/** `WorkerRpcs` as far as a stand-in worker answers it. */
export const StandInRpcs = WorkerRpcs.omit(
  "worker.nudge",
  "worker.startSession",
  "worker.message",
  "worker.catalog",
  "worker.command",
  "worker.transcript",
  "worker.transcriptMessage",
  "worker.followSession",
  "worker.compact",
  "worker.stopSession",
  "worker.stopLeft",
  "worker.interruptSession",
  "worker.stopScript",
  "worker.renameSession",
  "worker.focusSession",
  "worker.models",
  "worker.setSessionModel",
  "worker.checkMove",
  "worker.packSession",
  "worker.unpackSession",
  "worker.notify",
  "worker.inboxSend",
  "worker.inboxWithdraw",
  "worker.selfUpdate",
  "worker.scanRepos",
  "worker.gatherPull",
);

export interface WorkerHooks {
  /** What `worker.describe` reports as its version. */
  readonly version?: string;
  /** `worker.describe` waits for this before answering, so a test can hold a reply back. */
  readonly gate?: Deferred.Deferred<void>;
  /** Opened when `worker.cancelRun` starts; it then never answers. */
  readonly cancelStarted?: Deferred.Deferred<void>;
  /** Opened when `worker.cancelRun` is interrupted, because its link dropped. */
  readonly cancelInterrupted?: Deferred.Deferred<void>;
}

export interface StandIn {
  readonly machine: MachineId;
  /** The stand-in's client for `TestRpcs`: what a worker calls on the server. */
  readonly server: RpcClient.FromGroup<
    typeof TestRpcs,
    RpcClientError.RpcClientError
  >;
  readonly link: Link;
  /** Closes the real socket from the worker's side, as a dropped connection does. */
  readonly drop: Effect.Effect<void>;
}

/**
 * The worker's end of a link over `socket`: the real mux as `W`, a client
 * for `TestRpcs` and a server for the part of `WorkerRpcs` above, answering
 * as `machine`. It lives in the caller's scope.
 */
export const standIn = Effect.fnUntraced(function* (
  socket: Socket.Socket,
  machine: MachineId,
  hooks: WorkerHooks = {},
): Effect.fn.Return<StandIn, Socket.SocketError, Scope.Scope> {
  const link = yield* openLink(socket, "W");

  const clientContext = yield* Layer.build(
    RpcClient.layerProtocolSocket({
      retryPolicy: Schedule.recurs(0),
      pingInterval: "10 seconds",
    }).pipe(
      Layer.provide(Layer.succeed(Socket.Socket, link.calls)),
      Layer.provide(RpcSerialization.layerJson),
    ),
  );

  const server = yield* RpcClient.make(TestRpcs).pipe(
    Effect.provideContext(clientContext),
  );

  const { server: linkServer, accept } = yield* makeLinkServer;

  yield* Layer.build(
    RpcServer.layer(StandInRpcs).pipe(
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(Layer.succeed(SocketServer.SocketServer, linkServer)),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(
        StandInRpcs.toLayer({
          "worker.describe": () =>
            (hooks.gate === undefined
              ? Effect.void
              : Deferred.await(hooks.gate)
            ).pipe(
              Effect.as(
                Described.make({
                  machine,
                  version: hooks.version ?? "stand-in",
                  protocol,
                  freeLanes: 2,
                  runs: [],
                  sessions: [],
                }),
              ),
            ),
          "worker.followRun": ({ run }) =>
            Stream.make("one", "two", "three").pipe(
              Stream.map((line) => LogLine.make({ run, line })),
            ),
          "worker.cancelRun": ({ run }) =>
            (hooks.cancelStarted === undefined
              ? Effect.void
              : Deferred.succeed(hooks.cancelStarted, undefined)
            ).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                hooks.cancelInterrupted === undefined
                  ? Effect.void
                  : Deferred.succeed(hooks.cancelInterrupted, undefined),
              ),
              Effect.andThen(Effect.fail(new NotRunningHere({ run }))),
            ),
        }),
      ),
    ),
  );

  yield* accept(link);

  const writer = yield* socket.writer;

  return {
    machine,
    server,
    link,
    drop: writer
      .write(new Socket.CloseEvent(1000, "dropped"))
      .pipe(Effect.ignore),
  };
});

/** Polls until `read` satisfies `done`, for state that settles after a socket event. */
export const until = <A>(
  read: Effect.Effect<A>,
  done: (value: A) => boolean,
): Effect.Effect<A> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const value = yield* read;

      if (done(value)) return value;

      yield* Effect.sleep("10 millis");
    }

    return yield* read;
  });

export const capabilities: Hello["capabilities"] = {
  os: "linux",
  arch: "x64",
  runners: ["headless"],
  tools: ["gh"],
  steps: [],
};

/** A worker's first call on its connection, as the stand-in says it. */
export const sayHello = (
  worker: StandIn,
  overrides: Partial<
    Pick<
      Hello,
      | "machine"
      | "protocol"
      | "version"
      | "capabilities"
      | "instance"
      | "restart"
    >
  > = {},
) =>
  worker.server["machines.hello"]({
    machine: worker.machine,
    protocol,
    version: "1.0.0",
    instance: `${worker.machine}-process`,
    capabilities,
    ...overrides,
  });

/**
 * One in-memory connection for `machine`: the server's `Channel.connect`
 * running in the caller's scope on one end of a socket pair, and a stand-in
 * worker on the other.
 */
export const attach = Effect.fnUntraced(function* (
  machine: MachineId,
  hooks: WorkerHooks = {},
) {
  const channel = yield* Channel;
  const pair = yield* memoryPair;

  yield* Effect.forkScoped(
    channel.connect(TestRpcs, pair.server, {
      token: `tok_${machine}`,
      scope: "worker",
      machine,
    }),
  );

  return yield* standIn(pair.worker, machine, hooks);
});
