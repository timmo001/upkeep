/**
 * The Live service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  Explained,
  LiveChange,
  LiveFilter,
  LiveItem,
  LiveItemGone,
  LiveKey,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("live.snapshot", {
    payload: LiveFilter,
    success: Schema.Array(LiveItem),
  }),
  Rpc.make("live.changes", {
    payload: LiveFilter,
    success: LiveChange,
    stream: true,
  }),
  Rpc.make("live.explain", {
    payload: LiveKey,
    success: Explained,
    error: LiveItemGone,
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      snapshot: (input) => call(client["live.snapshot"](input)),
      changes: (input) => stream(client["live.changes"](input)),
      explain: (input) => call(client["live.explain"](input)),
    });
  }),
);
