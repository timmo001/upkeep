/**
 * The server's front door: HTTP for the dashboard, health, backup download
 * and pairing, and RPC for everything else (`ServerRpcs` over its route and
 * each worker's channel). Phase 0 serves health and the dashboard; the RPC
 * route and the rest join as their services land.
 *
 * The dashboard is one page at `/`. Its panels and sheets open from the
 * page, never from paths, so any other path that isn't a built file is a
 * 404, old routes included.
 */
import { protocol } from "@upkeep/api/protocol";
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
export const layer = HttpRouter.serve(Layer.mergeAll(health, dashboard), {
  disableListenLog: true,
});
