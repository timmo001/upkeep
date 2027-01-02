/**
 * The server's front door: HTTP for the dashboard, health, backup download,
 * the repositories `dot` lists, the Pull requests sheet's routes (`/api/pull-requests`), the right column's (`/api/commits` and `/api/catch-up/seen`), a move's pack (`moves/Http.ts`), pairing, requests from the home speakers (`/api/requests`), a token revoking itself (`tokens/Http.ts`), Home Assistant's status (`/api/home`), and RPC for everything else: `ServerRpcs` at `rpcPath`, the
 * dashboard's one socket at `rpcSocketPath` (`socket.ts`) and each worker's
 * channel at `channelPath`. Every route but health, the
 * pairing completion and the dashboard's files needs the bearer token in
 * `authHeader`. The RPC routes answer all of `ServerRpcs` with the handlers
 * in `rpc.ts`; a worker's channel answers the same group over its
 * WebSocket. The services and handlers the
 * routes call come from the caller, through `services.ts`.
 *
 * The dashboard is one page at `/`. Its panels and sheets open from the
 * page, never from paths, so any other path that isn't a built file is a
 * 404, old routes included. A dashboard built from another commit than the
 * server is refused at the RPC route and the socket with a 426 (`guard.ts`),
 * and health says which version runs.
 */
import { protocol, rpcPath } from "@upkeep/api/protocol";
import { ServerRpcs } from "@upkeep/api/server";
import { fileResponse } from "@timmo001/groundwork-pwa/server";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as BackupsHttp from "../backups/Http.ts";
import * as HomeHttp from "../home/Http.ts";
import * as ChannelHttp from "../machines/Http.ts";
import * as MarksHttp from "../marks/Http.ts";
import * as MovesHttp from "../moves/Http.ts";
import * as PairingHttp from "../pairing/Http.ts";
import * as PullRequestsHttp from "../pull-requests/Http.ts";
import * as RepositoriesHttp from "../repositories/Http.ts";
import * as RequestsHttp from "../requests/Http.ts";
import * as SidebarHttp from "../sidebar/Http.ts";
import { serverId } from "../store/baseline.ts";
import * as TokensHttp from "../tokens/Http.ts";
import { DashboardFiles } from "./DashboardFiles.ts";
import * as Guard from "./guard.ts";
import { requestLog } from "./requestLog.ts";
import * as RpcSocket from "./socket.ts";

const health = Layer.unwrap(
  Effect.gen(function* () {
    const id = yield* serverId.pipe(Effect.catchTag("SqlError", Effect.die));

    return HttpRouter.add(
      "GET",
      "/api/health",
      Effect.gen(function* () {
        return HttpServerResponse.jsonUnsafe({
          version: yield* Guard.RunningVersion,
          protocol,
          id,
        });
      }),
    );
  }),
);

const rpc = RpcServer.layerHttp({
  group: ServerRpcs,
  path: rpcPath,
  protocol: "http",
}).pipe(Layer.provide(RpcSerialization.layerNdjson));

const notFound = HttpServerResponse.empty({ status: 404 });

const dashboard = Layer.unwrap(
  Effect.gen(function* () {
    const files = yield* DashboardFiles;

    const responses = new Map(
      [...files].map(([name, body]) => [name, fileResponse(name, body)]),
    );

    return HttpRouter.add("GET", "/*", (request) => {
      const name = new URL(request.url, "http://upkeep").pathname.slice(1);

      return Effect.succeed(
        responses.get(name === "" ? "index.html" : name) ?? notFound,
      );
    });
  }),
);

/** The routes, served on whichever `HttpServer` the caller provides. */
export const layer = HttpRouter.serve(
  Layer.mergeAll(
    health,
    rpc,
    RpcSocket.route,
    PairingHttp.routes,
    BackupsHttp.route,
    RepositoriesHttp.route,
    MarksHttp.routes,
    PullRequestsHttp.routes,
    SidebarHttp.routes,
    RequestsHttp.routes,
    TokensHttp.routes,
    HomeHttp.routes,
    ChannelHttp.route(ServerRpcs),
    MovesHttp.route,
    dashboard,
    Guard.layer,
  ),
  { disableListenLog: true, disableLogger: true, middleware: requestLog },
);
