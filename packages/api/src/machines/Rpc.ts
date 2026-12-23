/**
 * The Machines service's RPC group, and `layerRemote`, the service answered
 * by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { MachineId } from "../ids.ts";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  Hello,
  Machine,
  MachineLoad,
  MachineNotFound,
  MachineRef,
  NoMachine,
  PlaceRequest,
  ProtocolMismatch,
  SetName,
  SetPlacement,
  Welcome,
  WrongMachine,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("machines.list", { success: Schema.Array(Machine) }),
  Rpc.make("machines.get", {
    payload: MachineRef,
    success: Machine,
    error: MachineNotFound,
  }),
  Rpc.make("machines.hello", {
    payload: Hello,
    success: Welcome,
    error: Schema.Union([ProtocolMismatch, WrongMachine]),
  }),
  Rpc.make("machines.setPlacement", {
    payload: SetPlacement,
    success: Machine,
    error: MachineNotFound,
  }),
  Rpc.make("machines.setName", {
    payload: SetName,
    success: Machine,
    error: MachineNotFound,
  }),
  Rpc.make("machines.place", {
    payload: PlaceRequest,
    success: MachineId,
    error: NoMachine,
  }),
  Rpc.make("machines.forget", { payload: MachineRef, error: MachineNotFound }),
  Rpc.make("machines.reportLoad", { payload: MachineLoad }),
  Rpc.make("machines.changes", {
    success: Schema.Array(Machine),
    stream: true,
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      list: () => call(client["machines.list"]()),
      get: (input) => call(client["machines.get"](input)),
      hello: (input) => call(client["machines.hello"](input)),
      setPlacement: (input) => call(client["machines.setPlacement"](input)),
      setName: (input) => call(client["machines.setName"](input)),
      place: (input) => call(client["machines.place"](input)),
      // A call over RPC reserves nothing, so it has nothing to give back
      release: () => Effect.void,
      forget: (input) => call(client["machines.forget"](input)),
      reportLoad: (input) => call(client["machines.reportLoad"](input)),
      changes: () => stream(client["machines.changes"]()),
    });
  }),
);
