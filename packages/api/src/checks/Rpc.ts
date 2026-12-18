/**
 * The Checks service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  Check,
  CheckFilter,
  CheckNotFound,
  FinishCheck,
  FreshQuery,
  Freshness,
  StartCheck,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("checks.start", { payload: StartCheck, success: Check }),
  Rpc.make("checks.finish", {
    payload: FinishCheck,
    success: Check,
    error: CheckNotFound,
  }),
  Rpc.make("checks.fresh", { payload: FreshQuery, success: Freshness }),
  Rpc.make("checks.list", {
    payload: CheckFilter,
    success: Schema.Array(Check),
  }),
  Rpc.make("checks.changes", { success: Check, stream: true }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      start: (input) => call(client["checks.start"](input)),
      finish: (input) => call(client["checks.finish"](input)),
      fresh: (input) => call(client["checks.fresh"](input)),
      list: (input) => call(client["checks.list"](input)),
      changes: () => stream(client["checks.changes"]()),
    });
  }),
);
