import { Effect, Layer } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call } from "../remote.ts";
import { Add, Landed, Pushed, Since } from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("summary.add", { payload: Add }),
  Rpc.make("summary.record", { payload: Landed }),
  Rpc.make("summary.since", { payload: Since, success: Pushed }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      add: (input) => call(client["summary.add"](input)),
      record: (input) => call(client["summary.record"](input)),
      since: (input) => call(client["summary.since"](input)),
    });
  }),
);
