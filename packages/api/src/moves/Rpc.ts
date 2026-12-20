/**
 * The Moves service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import { Move, MoveRef, MoveRefused, Moves, MoveStart } from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("moves.start", {
    payload: MoveStart,
    success: Move,
    error: MoveRefused,
  }),
  Rpc.make("moves.list", { success: Moves }),
  Rpc.make("moves.cancel", {
    payload: MoveRef,
    success: Move,
    error: MoveRefused,
  }),
  Rpc.make("moves.changes", { success: Move, stream: true }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      start: (input) => call(client["moves.start"](input)),
      list: () => call(client["moves.list"]()),
      cancel: (input) => call(client["moves.cancel"](input)),
      changes: () => stream(client["moves.changes"]()),
    });
  }),
);
