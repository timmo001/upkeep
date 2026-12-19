/**
 * `GET /api/rpc/socket`: `ServerRpcs` for the dashboard over one WebSocket,
 * so a page's many streams share one connection instead of each holding one
 * of the six a browser opens to a server over HTTP/1.1. A browser can't set
 * `Authorization` on a WebSocket, so the page names its token as a
 * subprotocol (`bearerProtocol`); the upgrade turns that into the bearer
 * header every call on the socket carries, and the same `Authenticated`
 * middleware as the HTTP route verifies it call by call, so a bad or revoked
 * token fails each call with `Unauthorized` just as it does over HTTP. The
 * subprotocol header itself is dropped, so the secret travels on only under
 * the header names Effect redacts.
 */
import {
  authHeader,
  bearer,
  bearerProtocolPrefix,
  rpcSocketPath,
} from "@upkeep/api/protocol";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Option } from "effect";
import { Headers, HttpRouter, HttpServerRequest } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

const offeredHeader = "sec-websocket-protocol";

/** The token among a WebSocket's offered subprotocols, if it named one. */
export const bearerOf = (offered: string | undefined) =>
  offered
    ?.split(",")
    .map((protocol) => protocol.trim())
    .find((protocol) => protocol.startsWith(bearerProtocolPrefix))
    ?.slice(bearerProtocolPrefix.length) || undefined;

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const { protocol, httpEffect } =
      yield* RpcServer.makeProtocolWithHttpEffectWebsocket;

    const upgrade = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      const token = bearerOf(
        Option.getOrUndefined(Headers.get(request.headers, offeredHeader)),
      );

      const headers = Headers.remove(request.headers, offeredHeader);

      return yield* Effect.provideService(
        httpEffect,
        HttpServerRequest.HttpServerRequest,
        request.modify({
          headers:
            token === undefined
              ? headers
              : Headers.set(headers, authHeader, bearer(token)),
        }),
      );
    });

    return Layer.mergeAll(
      RpcServer.layer(ServerRpcs).pipe(
        Layer.provide(Layer.succeed(RpcServer.Protocol, protocol)),
      ),
      HttpRouter.add("GET", rpcSocketPath, upgrade),
    );
  }),
).pipe(Layer.provide(RpcSerialization.layerJson));
