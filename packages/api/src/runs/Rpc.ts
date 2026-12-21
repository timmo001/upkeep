/**
 * The Runs service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides. Workers call
 * `claim`, `heartbeat`, `progress`, `finish` and `release` over their channel.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { AutomationNotFound } from "../automations/Schema.ts";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  Claim,
  Finished,
  LeaseLost,
  LeaseRef,
  NewPark,
  Park,
  Progress,
  Queue,
  Queued,
  Run,
  RunChange,
  RunFilter,
  RunNotFound,
  Release,
  RunRef,
  Unpark,
  UpkeepEvent,
  WorkTimeStatus,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("runs.queue", {
    payload: Queue,
    success: Queued,
    error: AutomationNotFound,
  }),
  Rpc.make("runs.get", { payload: RunRef, success: Run, error: RunNotFound }),
  Rpc.make("runs.list", { payload: RunFilter, success: Schema.Array(Run) }),
  Rpc.make("runs.cancel", { payload: RunRef, error: RunNotFound }),
  Rpc.make("runs.claim", { payload: Claim, success: Schema.Array(Run) }),
  Rpc.make("runs.heartbeat", {
    payload: LeaseRef,
    success: Run,
    error: Schema.Union([RunNotFound, LeaseLost]),
  }),
  Rpc.make("runs.progress", {
    payload: Progress,
    success: Run,
    error: Schema.Union([RunNotFound, LeaseLost]),
  }),
  Rpc.make("runs.finish", {
    payload: Finished,
    error: Schema.Union([RunNotFound, LeaseLost]),
  }),
  Rpc.make("runs.release", {
    payload: Release,
    error: Schema.Union([RunNotFound, LeaseLost]),
  }),
  Rpc.make("runs.park", { payload: NewPark, success: Park }),
  Rpc.make("runs.unpark", { payload: Unpark }),
  Rpc.make("runs.parks", { success: Schema.Array(Park) }),
  Rpc.make("runs.emit", {
    payload: UpkeepEvent,
    success: Schema.Array(Queued),
  }),
  Rpc.make("runs.workTime", { success: WorkTimeStatus }),
  Rpc.make("runs.changes", { success: RunChange, stream: true }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      queue: (input) => call(client["runs.queue"](input)),
      get: (input) => call(client["runs.get"](input)),
      list: (input) => call(client["runs.list"](input)),
      cancel: (input) => call(client["runs.cancel"](input)),
      claim: (input) => call(client["runs.claim"](input)),
      heartbeat: (input) => call(client["runs.heartbeat"](input)),
      progress: (input) => call(client["runs.progress"](input)),
      finish: (input) => call(client["runs.finish"](input)),
      release: (input) => call(client["runs.release"](input)),
      park: (input) => call(client["runs.park"](input)),
      unpark: (input) => call(client["runs.unpark"](input)),
      parks: () => call(client["runs.parks"]()),
      emit: (input) => call(client["runs.emit"](input)),
      workTime: () => call(client["runs.workTime"]()),
      changes: () => stream(client["runs.changes"]()),
    });
  }),
);
