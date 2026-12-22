/**
 * The dashboard's way to the server: every service's `layerRemote` over
 * Effect RPC, by default on one WebSocket at `rpcSocketPath`, so all of a
 * page's calls and streams share one connection; over HTTP/1.1 each stream
 * held a connection of its own, and the browser's six ran out before the
 * page had loaded. The token rides as a subprotocol, since a browser can't
 * set a header on a WebSocket. `http` is the same calls over HTTP at
 * `rpcPath`, with the NDJSON serialization and the token as the bearer, for
 * a host that carries no WebSockets. Both name the build version for the
 * server's guard and keep the page watching which version the server runs
 * (`version.ts`). Areas run their calls on the one
 * `ManagedRuntime` the shell provides in `remoteContext`, never one of their
 * own.
 */
import * as Automations from "@upkeep/api/automations/Rpc";
import * as Checks from "@upkeep/api/checks/Rpc";
import * as Coordinators from "@upkeep/api/coordinators/Rpc";
import * as GitHub from "@upkeep/api/github/Rpc";
import * as Held from "@upkeep/api/held/Rpc";
import * as Inbox from "@upkeep/api/inbox/Rpc";
import * as Infra from "@upkeep/api/infra/Rpc";
import * as Live from "@upkeep/api/live/Rpc";
import * as Log from "@upkeep/api/log/Rpc";
import * as Machines from "@upkeep/api/machines/Rpc";
import * as Moves from "@upkeep/api/moves/Rpc";
import * as Notifier from "@upkeep/api/notifier/Rpc";
import {
  bearerProtocol,
  rpcSocketPath,
  rpcSocketProtocol,
} from "@upkeep/api/protocol";
import * as Requests from "@upkeep/api/requests/Rpc";
import * as Runs from "@upkeep/api/runs/Rpc";
import * as Sessions from "@upkeep/api/sessions/Rpc";
import * as Wiki from "@upkeep/api/wiki/Rpc";
import * as Work from "@upkeep/api/work/Rpc";
import { Effect, Layer, ManagedRuntime, Schedule } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { versionQuery } from "./build-version.ts";
import type { Transport } from "./contexts.ts";
import { overHttp } from "./http.ts";
import { versionWatch, type VersionWatch } from "./version.ts";
import { keepWorkerSession } from "./worker-session.ts";

/** Where the page keeps its token once it's paired. */
export const tokenKey = "upkeep.token";

/** Where the page keeps what kind of token that is, so it knows which page to draw. */
export const scopeKey = "upkeep.scope";

const services = Layer.mergeAll(
  Automations.layerRemote,
  Checks.layerRemote,
  Coordinators.layerRemote,
  GitHub.layerRemote,
  Held.layerRemote,
  Inbox.layerRemote,
  Infra.layerRemote,
  Live.layerRemote,
  Log.layerRemote,
  Machines.layerRemote,
  Moves.layerRemote,
  Notifier.layerRemote,
  Requests.layerRemote,
  Runs.layerRemote,
  Sessions.layerRemote,
  Wiki.layerRemote,
  Work.layerRemote,
);

/**
 * The socket's address on `server`: `ws:` for `http:`, `wss:` for `https:`,
 * with the dashboard's build version as the query parameter the server's
 * version guard reads, as a browser can't set a header here.
 */
export const socketUrl = (server: string) => {
  const url = new URL(`${rpcSocketPath}${versionQuery}`, server);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.href;
};

/** The token the page keeps, trimmed of anything pasted around it; none when blank. */
export const storedToken = (stored: string | null) => {
  const token = stored?.trim() ?? "";

  return token === "" ? undefined : token;
};

/** A WebSocket subprotocol is an RFC 6455 token: these characters, at least one. */
const subprotocol = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * What the page offers the socket: `rpcSocketProtocol` first, as the server
 * insists, then its token. A token that can't be a subprotocol isn't
 * offered, since `new WebSocket` would throw on it: the server then refuses
 * every call as missing a token, and the page shows it must pair again.
 */
export const offeredProtocols = (token: string) =>
  subprotocol.test(bearerProtocol(token))
    ? [rpcSocketProtocol, bearerProtocol(token)]
    : [rpcSocketProtocol];

/**
 * The global WebSocket, which asks the server what version it runs when the
 * socket fails: a refused upgrade (a 426) tells the page nothing more.
 */
const checkingConstructor = (watch: VersionWatch) =>
  Layer.effect(Socket.WebSocketConstructor)(
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;

      return (url, options) => {
        const socket = open(url, options);

        socket.addEventListener(
          "error",
          () => void Effect.runPromise(watch.check),
        );

        return socket;
      };
    }),
  ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));

/**
 * How the socket reconnects: RPC's own default, backing off to every 5
 * seconds, until the page has been told the server runs another build. A
 * socket the server refuses with a 426 would be refused again every time, so
 * it waits there until the page is reloaded.
 */
export const reconnecting = (watch: Pick<VersionWatch, "changed">) =>
  Schedule.min([Schedule.exponential(500, 1.5), Schedule.spaced(5000)]).pipe(
    Schedule.addDelay(() =>
      Effect.suspend(() =>
        watch.changed() ? Effect.never : Effect.succeed(0),
      ),
    ),
  );

const overSocket = (server: string, token: string, watch: VersionWatch) =>
  RpcClient.layerProtocolSocket({ retryPolicy: reconnecting(watch) }).pipe(
    Layer.provide(
      Socket.layerWebSocket(socketUrl(server), {
        protocols: offeredProtocols(token),
      }),
    ),
    Layer.provide(checkingConstructor(watch)),
    Layer.provide(RpcSerialization.layerJson),
  );

/** Every service, answered by the server at `server` with `token`. */
export const remote = (
  server: string,
  token: string,
  transport: Transport = "socket",
) => {
  // The worker answers a notification's button with what the page last connected with
  void keepWorkerSession(server, token);

  const watch = versionWatch(server);

  return ManagedRuntime.make(
    Layer.mergeAll(
      services.pipe(
        Layer.provide(
          transport === "http"
            ? overHttp(server, token)
            : overSocket(server, token, watch),
        ),
      ),
      watch.layer,
    ),
  );
};

export type Remote = ReturnType<typeof remote>;
