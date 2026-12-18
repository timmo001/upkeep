/**
 * The Automations service's RPC group, and `layerRemote`, the service
 * answered by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { call } from "../remote.ts";
import { Queued } from "../runs/Schema.ts";
import {
  Automation,
  AutomationFilter,
  AutomationNotFound,
  AutomationRef,
  Definition,
  InvalidDefinition,
  Reloaded,
  SetEnabled,
  TryIt,
  Validate,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("automations.list", {
    payload: AutomationFilter,
    success: Schema.Array(Automation),
  }),
  Rpc.make("automations.get", {
    payload: AutomationRef,
    success: Automation,
    error: AutomationNotFound,
  }),
  Rpc.make("automations.reload", { success: Reloaded }),
  Rpc.make("automations.validate", {
    payload: Validate,
    success: Definition,
    error: InvalidDefinition,
  }),
  Rpc.make("automations.setEnabled", {
    payload: SetEnabled,
    success: Automation,
    error: AutomationNotFound,
  }),
  Rpc.make("automations.tryIt", {
    payload: TryIt,
    success: Queued,
    error: AutomationNotFound,
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs);

    return Service.of({
      list: (input) => call(client["automations.list"](input)),
      get: (input) => call(client["automations.get"](input)),
      reload: () => call(client["automations.reload"]()),
      validate: (input) => call(client["automations.validate"](input)),
      setEnabled: (input) => call(client["automations.setEnabled"](input)),
      tryIt: (input) => call(client["automations.tryIt"](input)),
    });
  }),
);
