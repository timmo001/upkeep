/**
 * The version guard on the front door (release-17: 3l). A dashboard names its
 * build version on every call (`clientVersionHeader` over HTTP, the same name
 * as a query parameter on the socket's address, since a browser can't set a
 * header on a WebSocket); the RPC route (`/api/rpc` and `/api/rpc/`) and the
 * socket's upgrade answer a dashboard built from another commit than the
 * running server with a 426 and the running version, so the page offers a
 * reload instead of calling a server it no longer matches. Any difference is
 * refused, a dashboard ahead of the server after a rollback too, since the
 * wire may have changed either way; a swapped build and the package of the
 * same commit are one build (`sameBuild`). The CLI, the plugin and the workers
 * name no version, and a `dev` build on either side isn't held to one, so none
 * of them is ever refused. Every response carries the running version in
 * `serverVersionHeader`, for the dashboard's Updates.
 */
import {
  clientVersionHeader,
  rpcPath,
  serverVersionHeader,
} from "@upkeep/api/protocol";
import { sameBuild } from "@upkeep/api/swap";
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

/** Whether a caller that named `client` is on another build than the `running` server: another commit, a swap and its package counting as one. */
export const dashboardOnOtherBuild = (
  client: string | undefined,
  running: string,
) =>
  client !== undefined &&
  client !== "" &&
  client !== "dev" &&
  running !== "dev" &&
  !sameBuild(client, running);

/** The RPC route with or without its trailing slash, which is how `RpcClient.layerProtocolHttp` posts, and the socket under it. */
const guarded = (path: string) =>
  path === rpcPath || path.startsWith(`${rpcPath}/`);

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
          guarded(url.pathname) &&
          dashboardOnOtherBuild(named ?? undefined, running)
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
