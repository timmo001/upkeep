/**
 * `GET /api/channel`: a worker's WebSocket upgrade. The bearer token must be
 * a `worker` token naming its machine, else 401. The connection then lives
 * as long as this request does: the handler hands the upgraded socket to
 * `Channel.connect` and answers only when its link has closed (the platform
 * ends the request, and so the connection's scope, when the handler returns).
 * A plain GET that isn't an upgrade is a 400. The connection serves `group`
 * with the handlers the host provides its routes; the integrator mounts it
 * in `host/Host.ts`.
 */
import { channelPath } from "@upkeep/api/protocol";
import { Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { Rpc, RpcGroup } from "effect/rpc";
import { authorize } from "../tokens/Authenticated.ts";
import { Channel } from "./Channel.ts";

const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status });

export const route = <Rpcs extends Rpc.Any>(group: RpcGroup.RpcGroup<Rpcs>) =>
  HttpRouter.add(
    "GET",
    channelPath,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const channel = yield* Channel;

      const caller = yield* authorize(request.headers, "worker");

      if (caller.machine === undefined)
        return refused(401, "A worker token must name its machine");

      const socket = yield* request.upgrade;

      yield* channel.connect(group, socket, caller);

      return HttpServerResponse.empty();
    }).pipe(
      Effect.catchTags({
        Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
        HttpServerError: () =>
          Effect.succeed(refused(400, "This route needs a WebSocket upgrade")),
      }),
    ),
  );
