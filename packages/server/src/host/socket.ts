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
 *
 * Bun answers an upgrade with the first subprotocol offered and can't be
 * told otherwise, so the route takes only an upgrade that offers
 * `rpcSocketProtocol` first: the 101 can never carry the token back. A
 * request that isn't a WebSocket upgrade, or offers another first, is a 400.
 */
import {
  authHeader,
  bearer,
  bearerProtocolPrefix,
  rpcSocketPath,
  rpcSocketProtocol,
} from "@upkeep/api/protocol";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Option } from "effect";
import {
  Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

const offeredHeader = "sec-websocket-protocol";

const protocolsOf = (offered: string | undefined) =>
  (offered ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");

/** Whether the upgrade offers `rpcSocketProtocol` first, which is what Bun answers with. */
export const answersSafely = (offered: string | undefined) =>
  protocolsOf(offered)[0] === rpcSocketProtocol;

/** The token among a WebSocket's offered subprotocols, if it named one. */
export const bearerOf = (offered: string | undefined) =>
  protocolsOf(offered)
    .find((protocol) => protocol.startsWith(bearerProtocolPrefix))
    ?.slice(bearerProtocolPrefix.length) || undefined;

const refused = (message: string) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 });

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const { protocol, httpEffect } =
      yield* RpcServer.makeProtocolWithHttpEffectWebsocket;

    const upgrade = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      const asked = Option.getOrUndefined(
        Headers.get(request.headers, "upgrade"),
      );

      if (asked?.toLowerCase() !== "websocket")
        return refused("This route needs a WebSocket upgrade");

      const offered = Option.getOrUndefined(
        Headers.get(request.headers, offeredHeader),
      );

      if (!answersSafely(offered))
        return refused(`The first subprotocol must be ${rpcSocketProtocol}`);

      const token = bearerOf(offered);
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
