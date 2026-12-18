/**
 * The server's front door: HTTP for the dashboard, health, backup download
 * and pairing, and RPC for everything else: `ServerRpcs` at `rpcPath` and
 * each worker's channel at `channelPath`. Every route but health, the
 * pairing completion and the dashboard's files needs the bearer token in
 * `authHeader`. The RPC route answers each part's group as it merges, Infra
 * first, until it's the whole of `ServerRpcs`; the channel answers 503 until
 * S8 lands in wave 2. The services the routes call come from the caller,
 * through `services.ts`.
 *
 * The dashboard is one page at `/`. Its panels and sheets open from the
 * page, never from paths, so any other path that isn't a built file is a
 * 404, old routes included.
 */
import { Authenticated } from "@upkeep/api/auth";
import { Rpcs as AutomationsRpcs } from "@upkeep/api/automations/Rpc";
import { Rpcs as ChecksRpcs } from "@upkeep/api/checks/Rpc";
import { Rpcs as CoordinatorsRpcs } from "@upkeep/api/coordinators/Rpc";
import { Rpcs as HeldRpcs } from "@upkeep/api/held/Rpc";
import { Rpcs as InfraRpcs } from "@upkeep/api/infra/Rpc";
import { Rpcs as LogRpcs } from "@upkeep/api/log/Rpc";
import { channelPath, protocol, rpcPath } from "@upkeep/api/protocol";
import { Rpcs as WorkRpcs } from "@upkeep/api/work/Rpc";
import { fileResponse } from "@timmo001/groundwork-pwa/server";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as AutomationsHandlers from "../automations/Handlers.ts";
import * as BackupsHandlers from "../backups/Handlers.ts";
import * as BackupsHttp from "../backups/Http.ts";
import * as ChecksHandlers from "../checks/Handlers.ts";
import * as CoordinatorsHandlers from "../coordinators/Handlers.ts";
import * as HeldHandlers from "../held/Handlers.ts";
import * as LogHandlers from "../log/Handlers.ts";
import * as PairingHandlers from "../pairing/Handlers.ts";
import * as PairingHttp from "../pairing/Http.ts";
import * as SettingsHandlers from "../settings/Handlers.ts";
import * as Authenticate from "../tokens/Authenticated.ts";
import * as TokensHandlers from "../tokens/Handlers.ts";
import { version } from "../version.ts";
import * as WorkHandlers from "../work/Handlers.ts";
import { DashboardFiles } from "./DashboardFiles.ts";

const health = HttpRouter.add(
  "GET",
  "/api/health",
  HttpServerResponse.jsonUnsafe({ version, protocol }),
);

const rpc = RpcServer.layerHttp({
  group: InfraRpcs.merge(
    LogRpcs,
    CoordinatorsRpcs,
    WorkRpcs,
    HeldRpcs,
    ChecksRpcs,
    AutomationsRpcs,
  ).middleware(Authenticated),
  path: rpcPath,
  protocol: "http",
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      SettingsHandlers.layer,
      TokensHandlers.layer,
      PairingHandlers.layer,
      BackupsHandlers.layer,
      LogHandlers.layer,
      CoordinatorsHandlers.layer,
      WorkHandlers.layer,
      HeldHandlers.layer,
      ChecksHandlers.layer,
      AutomationsHandlers.layer,
      Authenticate.layer,
      RpcSerialization.layerNdjson,
    ),
  ),
);

const pending = HttpRouter.add(
  "GET",
  channelPath,
  HttpServerResponse.empty({ status: 503 }),
);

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
    PairingHttp.routes,
    BackupsHttp.route,
    pending,
    dashboard,
  ),
  { disableListenLog: true },
);
