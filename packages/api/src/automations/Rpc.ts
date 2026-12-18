/**
 * The Automations service's RPC group, and `layerRemote`, the service
 * answered by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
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
  Save,
  SaveFailed,
  SetEnabled,
  SetState,
  StateNotFound,
  StateOf,
  StateRef,
  StepState,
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
  Rpc.make("automations.save", {
    payload: Save,
    success: Automation,
    error: Schema.Union([InvalidDefinition, SaveFailed]),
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
  Rpc.make("automations.state", {
    payload: StateRef,
    success: StepState,
    error: StateNotFound,
  }),
  Rpc.make("automations.states", {
    payload: StateOf,
    success: Schema.Array(StepState),
  }),
  Rpc.make("automations.setState", {
    payload: SetState,
    success: StepState,
    error: AutomationNotFound,
  }),
  Rpc.make("automations.clearState", { payload: StateRef }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      list: (input) => call(client["automations.list"](input)),
      get: (input) => call(client["automations.get"](input)),
      reload: () => call(client["automations.reload"]()),
      validate: (input) => call(client["automations.validate"](input)),
      save: (input) => call(client["automations.save"](input)),
      setEnabled: (input) => call(client["automations.setEnabled"](input)),
      tryIt: (input) => call(client["automations.tryIt"](input)),
      state: (input) => call(client["automations.state"](input)),
      states: (input) => call(client["automations.states"](input)),
      setState: (input) => call(client["automations.setState"](input)),
      clearState: (input) => call(client["automations.clearState"](input)),
    });
  }),
);
