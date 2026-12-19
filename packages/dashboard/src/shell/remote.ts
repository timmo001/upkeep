/**
 * The dashboard's way to the server: every service's `layerRemote` over
 * Effect RPC, by default on one WebSocket at `rpcSocketPath`, so all of a
 * page's calls and streams share one connection; over HTTP/1.1 each stream
 * held a connection of its own, and the browser's six ran out before the
 * page had loaded. The token rides as a subprotocol, since a browser can't
 * set a header on a WebSocket. `http` is the same calls over HTTP at
 * `rpcPath`, with the NDJSON serialization and the token as the bearer, for
 * a host that carries no WebSockets. Areas run their calls on the one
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
import * as Notifier from "@upkeep/api/notifier/Rpc";
import {
  bearerProtocol,
  rpcPath,
  rpcSocketPath,
  rpcSocketProtocol,
} from "@upkeep/api/protocol";
import * as Runs from "@upkeep/api/runs/Rpc";
import * as Sessions from "@upkeep/api/sessions/Rpc";
import * as Wiki from "@upkeep/api/wiki/Rpc";
import * as Work from "@upkeep/api/work/Rpc";
import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import type { Transport } from "./contexts.ts";

/** Where the page keeps its token once it's paired. */
export const tokenKey = "upkeep.token";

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
  Notifier.layerRemote,
  Runs.layerRemote,
  Sessions.layerRemote,
  Wiki.layerRemote,
  Work.layerRemote,
);

/** The socket's address on `server`: `ws:` for `http:`, `wss:` for `https:`. */
export const socketUrl = (server: string) => {
  const url = new URL(rpcSocketPath, server);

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

const overSocket = (server: string, token: string) =>
  RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(socketUrl(server), {
        protocols: offeredProtocols(token),
      }),
    ),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerJson),
  );

const overHttp = (server: string, token: string) =>
  RpcClient.layerProtocolHttp({
    url: new URL(rpcPath, server).href,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.bearerToken(token),
    ),
  }).pipe(
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(FetchHttpClient.layer),
  );

/** Every service, answered by the server at `server` with `token`. */
export const remote = (
  server: string,
  token: string,
  transport: Transport = "socket",
) =>
  ManagedRuntime.make(
    services.pipe(
      Layer.provide(
        transport === "http"
          ? overHttp(server, token)
          : overSocket(server, token),
      ),
    ),
  );

export type Remote = ReturnType<typeof remote>;
