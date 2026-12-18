/**
 * The server's front door: HTTP for the dashboard, health, backup download
 * and pairing, and RPC for everything else: `ServerRpcs` at `rpcPath` and
 * each worker's channel at `channelPath`. Every route but health, the
 * pairing completion and the dashboard's files needs the bearer token in
 * `authHeader`. Phase 0 serves health and the dashboard, and answers 503 on
 * the routes whose services haven't landed; the integrator wires each one
 * as its part merges (RPC and pairing in wave 1, the channel in wave 2).
 *
 * The dashboard is one page at `/`. Its panels and sheets open from the
 * page, never from paths, so any other path that isn't a built file is a
 * 404, old routes included.
 */
import {
  channelPath,
  pairingPaths,
  protocol,
  rpcPath,
} from "@upkeep/api/protocol";
import { fileResponse } from "@timmo001/groundwork-pwa/server";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { version } from "../version.ts";
import { DashboardFiles } from "./DashboardFiles.ts";

const health = HttpRouter.add(
  "GET",
  "/api/health",
  HttpServerResponse.jsonUnsafe({ version, protocol }),
);

const notYet = HttpServerResponse.empty({ status: 503 });

const pending = Layer.mergeAll(
  HttpRouter.add("POST", rpcPath, notYet),
  HttpRouter.add("GET", channelPath, notYet),
  HttpRouter.add("POST", pairingPaths.start, notYet),
  HttpRouter.add("POST", pairingPaths.complete, notYet),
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
  Layer.mergeAll(health, pending, dashboard),
  { disableListenLog: true },
);
