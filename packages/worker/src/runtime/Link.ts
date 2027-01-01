/**
 * The worker's one WebSocket to the server, redialled for as long as the
 * worker lives, with Effect RPC both ways over it through the multiplexer in
 * `@upkeep/api/mux`: this side's `RpcClient` calls `ServerRpcs` over a
 * persistent calls socket that waits for each next link, and its `RpcServer`
 * answers `WorkerRpcs` on every link's answers socket. A call made while
 * disconnected fails at once with `RpcClientError`, a call in flight when the
 * link drops fails and isn't replayed (state changes carry a key), and a
 * ping timeout drops the real link so a half-open one redials.
 */
import { makeLinkServer, openLink } from "@upkeep/api/mux";
import type { Link as MuxLink } from "@upkeep/api/mux";
import { authHeader, bearer, channelPath } from "@upkeep/api/protocol";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Random,
  Redacted,
  Ref,
  type Scope,
  Schedule,
  Stream,
} from "effect";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { reconnectDelay, stableLink } from "./backoff.ts";

/** A link that has just come up. */
export interface Up {
  readonly id: number;
  /** Completes when the link has ended. */
  readonly closed: Effect.Effect<void>;
}

interface Current {
  readonly id: number;
  readonly link: MuxLink;
  readonly writer: Socket.Writer;
  /** Completed to end the link from this side. */
  readonly dropped: Deferred.Deferred<void>;
}

export class Link extends Context.Service<
  Link,
  {
    /** Each link as it comes up; a subscriber hears the latest one first. */
    readonly ups: Stream.Stream<Up>;
    readonly isUp: Effect.Effect<boolean>;
    /** Ends the current real link, so the dial loop redials. */
    readonly drop: Effect.Effect<void>;
    /** The persistent socket this side's `RpcClient` runs over. */
    readonly calls: Socket.Socket;
    /** The server whose connections `WorkerRpcs` is served on, one per link. */
    readonly server: SocketServer.SocketServer["Service"];
  }
>()("@upkeep/worker/runtime/Link/Link") {}

export interface Options {
  /** The server's base URL, such as `https://upkeep.example`. */
  readonly server: string;
  readonly token: Redacted.Redacted;
}

/** The channel's address: `channelPath` on the server, with `http` mapped to `ws` and `https` to `wss`. */
export const channelUrl = (server: string) => {
  const url = new URL(channelPath, server);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.toString();
};

const notConnected = new Socket.SocketError({
  reason: new Socket.SocketWriteError({ cause: new Error("not connected") }),
});

const make = Effect.fnUntraced(function* (dial: Dial) {
  const ups = yield* PubSub.unbounded<Up>({ replay: 1 });
  const { server, accept } = yield* makeLinkServer;
  const current = yield* Ref.make(Option.none<Current>());
  const counter = yield* Ref.make(0);
  const served = yield* Ref.make(0);
  const attempts = yield* Ref.make(0);

  /** One link, from dialling to its end; how long it was up. */
  const link = Effect.scoped(
    Effect.gen(function* () {
      const real = yield* dial;

      const id = yield* Ref.updateAndGet(counter, (n) => n + 1);
      const dropped = yield* Deferred.make<void>();

      const mux = yield* openLink(
        real,
        "W",
        Ref.update(
          current,
          Option.filter((now) => now.id !== id),
        ),
      );

      const writer = yield* mux.calls.writer;

      yield* Ref.set(current, Option.some({ id, link: mux, writer, dropped }));
      yield* PubSub.publish(ups, { id, closed: mux.closed });
      yield* accept(mux);

      const since = yield* Clock.currentTimeMillis;

      yield* Effect.raceFirst(mux.closed, Deferred.await(dropped));

      return (yield* Clock.currentTimeMillis) - since;
    }),
  );

  yield* link.pipe(
    Effect.catch((error) =>
      Effect.logDebug("Couldn't reach the server", error).pipe(Effect.as(0)),
    ),
    Effect.flatMap((upMillis) =>
      Effect.gen(function* () {
        const attempt = upMillis >= stableLink ? 0 : yield* Ref.get(attempts);

        const jitter = yield* Random.next;

        yield* Effect.sleep(Duration.millis(reconnectDelay(attempt, jitter)));
        yield* Ref.set(attempts, attempt + 1);
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const onCurrent = <A>(
    use: (now: Current) => Effect.Effect<A, Socket.SocketError>,
  ) =>
    Ref.get(current).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(notConnected),
          onSome: use,
        }),
      ),
    );

  const calls = Socket.make({
    reader: Effect.gen(function* () {
      const sub = yield* PubSub.subscribe(ups);

      while (true) {
        const up = yield* PubSub.take(sub);
        const last = yield* Ref.get(served);
        const now = yield* Ref.get(current);

        if (up.id > last && Option.isSome(now) && now.value.id === up.id) {
          yield* Ref.set(served, up.id);

          return yield* now.value.link.calls.reader;
        }
      }
    }),
    writer: Effect.succeed({
      write: (chunk) => onCurrent((now) => now.writer.write(chunk)),
      writeAll: (chunks) => onCurrent((now) => now.writer.writeAll(chunks)),
    }),
  });

  return Link.of({
    ups: Stream.fromPubSub(ups),
    isUp: Effect.map(Ref.get(current), Option.isSome),
    drop: Ref.get(current).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (now) => Deferred.succeed(now.dropped, undefined),
        }),
      ),
      Effect.asVoid,
    ),
    calls,
    server,
  });
});

/** How a link is opened: a socket to the server, closed with the scope. */
export type Dial = Effect.Effect<
  Socket.Socket,
  Socket.SocketError,
  Scope.Scope
>;

/** The link over any dial, dialling from the moment the layer builds. */
export const layerDial = (dial: Dial) => Layer.effect(Link, make(dial));

/** The link over the server's WebSocket, which needs `Socket.WebSocketConstructor` so Tear can supply its own. */
export const layer = (options: Options) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const construct = yield* Socket.WebSocketConstructor;
      const url = channelUrl(options.server);

      const acquire = Effect.acquireRelease(
        Effect.try({
          try: () => {
            const ws = construct(url, {
              headers: { [authHeader]: bearer(Redacted.value(options.token)) },
            });

            // Effect takes a socket with `pause` for the `ws` package's, and a
            // write past 64 KiB unsent then waits for a callback that Bun's
            // own WebSocket never calls, so the worker could never stop. Goes
            // once https://github.com/Effect-TS/effect/issues/12683 is fixed
            Object.defineProperty(ws, "pause", { value: undefined });

            return ws;
          },
          catch: (cause) =>
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
            }),
        }),
        (ws) => Effect.sync(() => ws.close(1000)),
      );

      return layerDial(
        Socket.fromWebSocket(acquire, {
          openTimeout: "10 seconds",
          disableReconnects: true,
        }),
      );
    }),
  );

/**
 * The client protocol for `ServerRpcs`: the stock socket protocol over the
 * persistent calls socket, redialling every second, pinging every five, and
 * dropping the real link when a ping goes unanswered.
 */
export const layerProtocol = Layer.unwrap(
  Effect.gen(function* () {
    const link = yield* Link;

    return RpcClient.layerProtocolSocket({
      retryPolicy: Schedule.spaced("1 second"),
      pingInterval: "5 seconds",
      onPingTimeout: link.drop,
    }).pipe(Layer.provide(Layer.succeed(Socket.Socket, link.calls)));
  }),
).pipe(Layer.provide(RpcSerialization.layerJson));

/**
 * Serves `WorkerRpcs`' handlers on every link: one virtual connection each, so
 * a handler whose caller's link dropped is interrupted.
 */
export const layerServe = RpcServer.layerProtocolSocketServer.pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(Link, (link) =>
        Layer.succeed(SocketServer.SocketServer, link.server),
      ),
    ),
  ),
  Layer.provide(RpcSerialization.layerJson),
);
