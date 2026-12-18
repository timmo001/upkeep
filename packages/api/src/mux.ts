/**
 * The worker channel's multiplexer: two Effect RPC conversations over one
 * WebSocket. Each frame starts with the letter of the side that made the
 * call (`W` worker, `S` server), so each side's `RpcClient` and `RpcServer`
 * get a virtual `Socket` of their own and Effect's stock socket protocols
 * run unchanged on top. The server's end (S8) and the worker's (W1) both use
 * this one copy, lifted from the RPC spike.
 *
 * When the real socket ends, both virtual sockets fail with a close error:
 * a call in flight fails and isn't replayed, which is why calls that change
 * state carry a `key`.
 */
import { Deferred, Effect, Queue } from "effect";
import { NetAddress } from "effect/net";
import { Socket, SocketServer } from "effect/socket";

export type Side = "W" | "S";

export interface Link {
  /** This side's RpcClient traffic: its requests out, their replies in. */
  readonly calls: Socket.Socket;
  /** This side's RpcServer traffic: the peer's requests in, replies out. */
  readonly answers: Socket.Socket;
  /** Completes once the connection has ended. */
  readonly closed: Effect.Effect<void>;
  readonly isOpen: () => boolean;
}

const decoder = new TextDecoder();

const text = (frame: Uint8Array | string) =>
  frame instanceof Uint8Array ? decoder.decode(frame) : frame;

const linkClosed = new Socket.SocketError({
  reason: new Socket.SocketCloseError({
    code: 1006,
    closeReason: "link closed",
  }),
});

const virtualSocket = (
  frames: Queue.Dequeue<string, Socket.SocketError>,
  send: (frame: string) => Effect.Effect<void, Socket.SocketError>,
  close: (event: Socket.CloseEvent) => Effect.Effect<void, Socket.SocketError>,
): Socket.Socket =>
  Socket.make({
    reader: Effect.succeed({
      pull: Queue.takeAll(frames),
      upgrade: Socket.SocketUpgradeError.unsupported,
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Socket.isCloseEvent(chunk) ? close(chunk) : send(text(chunk)),
      writeAll: (chunks) =>
        Effect.forEach(chunks, (chunk) => send(text(chunk)), {
          discard: true,
        }),
    }),
  });

/**
 * Runs one live connection for the life of the scope, splitting its frames
 * by their first letter. `beforeClose` runs before either virtual socket
 * fails, so a reconnecting reader never picks up a dead link.
 */
export const openLink = Effect.fnUntraced(function* (
  real: Socket.Socket,
  local: Side,
  beforeClose: Effect.Effect<void> = Effect.void,
) {
  const peer: Side = local === "W" ? "S" : "W";
  const reader = yield* real.reader;
  const writer = yield* real.writer;
  const calls = yield* Queue.make<string, Socket.SocketError>();
  const answers = yield* Queue.make<string, Socket.SocketError>();
  const done = yield* Deferred.make<void>();

  yield* reader.pull.pipe(
    Effect.tap((frames) =>
      Effect.sync(() => {
        for (const frame of frames) {
          const value = text(frame);

          if (value[0] === local) Queue.offerUnsafe(calls, value.slice(1));
          else if (value[0] === peer)
            Queue.offerUnsafe(answers, value.slice(1));
        }
      }),
    ),
    Effect.forever,
    Effect.catchCause((cause) => Effect.logDebug("link read ended", cause)),
    Effect.ensuring(
      beforeClose.pipe(
        Effect.andThen(Queue.fail(calls, linkClosed)),
        Effect.andThen(Queue.fail(answers, linkClosed)),
        Effect.andThen(Deferred.succeed(done, undefined)),
      ),
    ),
    Effect.forkScoped,
  );

  const close = (event: Socket.CloseEvent) => writer.write(event);

  const link: Link = {
    calls: virtualSocket(calls, (frame) => writer.write(local + frame), close),
    answers: virtualSocket(
      answers,
      (frame) => writer.write(peer + frame),
      close,
    ),
    closed: Deferred.await(done),
    isOpen: () => !Deferred.isDoneUnsafe(done),
  };

  return link;
});

/**
 * A `SocketServer` fed by hand: each accepted link's `answers` socket is one
 * "connection", so `RpcServer.layerProtocolSocketServer` serves it as is.
 */
export const makeLinkServer = Effect.gen(function* () {
  const accepted = yield* Queue.make<Socket.Socket>();

  const server = SocketServer.SocketServer.of({
    address: NetAddress.unixPathAddress("rpc-mux"),
    run: (handler) =>
      Queue.take(accepted).pipe(
        Effect.flatMap((socket) =>
          Effect.forkChild(
            Effect.catchCause(handler(socket), (cause) =>
              Effect.logDebug("link handler ended", cause),
            ),
          ),
        ),
        Effect.forever,
      ),
  });

  return {
    server,
    accept: (link: Link) => Queue.offer(accepted, link.answers),
  };
});
