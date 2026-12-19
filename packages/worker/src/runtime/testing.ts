/**
 * What the runtime's Tear models share: an in-memory socket pair standing in
 * for a WebSocket, which can be closed from either end or made half-open (one
 * end stops reading), and a `Net` of them, standing in for the network between
 * a worker and the server: dialling it makes a pair and hands the server's end
 * to whoever accepts. Everything is made through Effect, so a trial's clock
 * and randomness govern it.
 */
import { Context, Effect, Layer, Queue, Random, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Socket } from "effect/socket";
import type { Dial } from "./Link.ts";

export type End = "worker" | "server";

const closed = () =>
  new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code: 1006, closeReason: "closed" }),
  });

export interface Pair {
  readonly worker: Socket.Socket;
  readonly server: Socket.Socket;
  /** Ends the connection: both ends' readers fail and writes fail. */
  readonly close: Effect.Effect<void>;
  /** Frames sent to this end are dropped from now on: it has stopped reading. */
  readonly mute: (end: End | null) => void;
  readonly isClosed: () => boolean;
}

/** A connection between a worker and a server, in memory. */
export const newPair = Effect.gen(function* () {
  const toWorker = yield* Queue.make<string | Uint8Array, Socket.SocketError>();
  const toServer = yield* Queue.make<string | Uint8Array, Socket.SocketError>();
  let ended = false;
  let muted: End | null = null;

  const close = Effect.suspend(() => {
    if (ended) return Effect.void;

    ended = true;

    return Queue.fail(toWorker, closed()).pipe(
      Effect.andThen(Queue.fail(toServer, closed())),
      Effect.asVoid,
    );
  });

  const end = (
    inbox: Queue.Dequeue<string | Uint8Array, Socket.SocketError>,
    peer: Queue.Enqueue<string | Uint8Array, Socket.SocketError>,
    peerEnd: End,
  ) => {
    const send = (chunk: string | Uint8Array | Socket.CloseEvent) =>
      Socket.isCloseEvent(chunk)
        ? close
        : ended
          ? Effect.fail(closed())
          : muted === peerEnd
            ? Effect.void
            : Effect.asVoid(Queue.offer(peer, chunk));

    return Socket.make({
      reader: Effect.succeed({
        pull: Queue.takeAll(inbox),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({
        write: send,
        writeAll: (chunks) => Effect.forEach(chunks, send, { discard: true }),
      }),
    });
  };

  const pair: Pair = {
    worker: end(toWorker, toServer, "server"),
    server: end(toServer, toWorker, "worker"),
    close,
    mute: (which) => {
      muted = which;
    },
    isClosed: () => ended,
  };

  return pair;
});

/** The network between one worker and the server. */
export interface Net {
  /** While false, a dial fails as an unreachable server does. */
  reachable: boolean;
  /** Connections the worker has opened, in order. */
  readonly pairs: Array<Pair>;
  /** The server's end of each new connection, for whoever accepts. */
  readonly accepted: Queue.Queue<{
    readonly pair: Pair;
    readonly epoch: number;
  }>;
  /** The worker's dial: a new pair, offered to the server's acceptor, closed with the scope. */
  readonly dial: Dial;
}

export const newNet = Effect.gen(function* () {
  const accepted = yield* Queue.make<{
    readonly pair: Pair;
    readonly epoch: number;
  }>();

  const net: Net = {
    reachable: true,
    pairs: [],
    accepted,
    dial: Effect.gen(function* () {
      if (!net.reachable)
        return yield* new Socket.SocketError({
          reason: new Socket.SocketOpenError({
            kind: "Unknown",
            cause: new Error("unreachable"),
          }),
        });

      const pair = yield* newPair;

      net.pairs.push(pair);

      yield* Effect.addFinalizer(() => pair.close);
      yield* Queue.offer(accepted, { pair, epoch: net.pairs.length });

      return pair.worker;
    }),
  };

  return net;
});

/** A test clock set before anything that forks a timer is built, and a `Random` seeded for the trial. */
export const clockFrom = (start: number) =>
  Layer.provideMerge(
    Layer.effectDiscard(TestClock.setTime(start)),
    TestClock.layer(),
  );

/** Whatever the seed names, as the seed `Random.withSeed` takes. */
export const seeded = <A, E, R>(effect: Effect.Effect<A, E, R>, seed: string) =>
  Random.withSeed(effect, seed);

/** The context a layer builds, kept open until the scope closes. */
export const build = <ROut, E>(
  layer: Layer.Layer<ROut, E>,
  scope: Scope.Scope,
  seed: string,
) => Effect.runPromise(seeded(Layer.buildWithScope(layer, scope), seed));

export type Built<ROut> = Context.Context<ROut>;
