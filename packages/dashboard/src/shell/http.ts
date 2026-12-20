/**
 * The page's HTTP route to the server's RPC at `rpcPath`, with the token as
 * the bearer and the build version named (`build-version.ts`). The page uses
 * it when it asks for plain HTTP, and the service worker to answer a held item
 * from a notification's button, which has no socket to use.
 */
import { rpcPath } from "@upkeep/api/protocol";
import { Layer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { versionHeaders } from "./build-version.ts";

export const overHttp = (server: string, token: string) =>
  RpcClient.layerProtocolHttp({
    url: new URL(rpcPath, server).href,
    transformClient: HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders(versionHeaders),
      ),
    ),
  }).pipe(
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(FetchHttpClient.layer),
  );
