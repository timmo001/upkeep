/**
 * The version guard on the front door (release-17: 3l). A dashboard names its
 * build version on every call (`clientVersionHeader` over HTTP, the same name
 * as a query parameter on the socket's address, since a browser can't set a
 * header on a WebSocket); the RPC route and the socket's upgrade answer a
 * dashboard on another version than the running server with a 426 and the
 * running version, so the page offers a reload instead of calling a server
 * it no longer matches. The CLI, the plugin and the workers name no version,
 * and a `dev` build on either side isn't held to one, so none of them is ever
 * refused. Every response carries the running version in
 * `serverVersionHeader`, for the dashboard's Updates.
 */
import {
  clientVersionHeader,
  rpcPath,
  rpcSocketPath,
  serverVersionHeader,
} from "@upkeep/api/protocol";
import { Context, Effect, Option } from "effect";
import {
  Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { version } from "../version.ts";

/** The version this server reports; a test sets another to see the guard refuse. */
export const RunningVersion = Context.Reference<string>(
  "@upkeep/server/host/RunningVersion",
  { defaultValue: () => version },
);

/** Whether a caller that named `client` is on another build than the `running` server. */
export const dashboardBehind = (client: string | undefined, running: string) =>
  client !== undefined &&
  client !== "" &&
  client !== "dev" &&
  running !== "dev" &&
  client !== running;

const guarded: ReadonlySet<string> = new Set([rpcPath, rpcSocketPath]);

const refusal = (running: string) =>
  HttpServerResponse.jsonUnsafe(
    {
      error: "This dashboard is on another version than the server",
      version: running,
    },
    { status: 426 },
  );

export const layer = HttpRouter.middleware(
  Effect.gen(function* () {
    const running = yield* RunningVersion;

    return (app) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://upkeep");

        const client = Option.getOrUndefined(
          Headers.get(request.headers, clientVersionHeader),
        );

        const named = client ?? url.searchParams.get(clientVersionHeader);

        const response =
          guarded.has(url.pathname) &&
          dashboardBehind(named ?? undefined, running)
            ? refusal(running)
            : yield* app;

        return HttpServerResponse.setHeader(
          response,
          serverVersionHeader,
          running,
        );
      });
  }),
  { global: true },
);
