/**
 * The server's end of the worker channel, as one service for Sessions, Runs
 * and the Inbox to call workers through: each connected, hello'd machine's
 * `WorkerRpcs` client, and a stream of machines connecting and dropping.
 * `Sql.ts` builds it beside `Machines.Service` from one shared state.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { WorkerRpcs } from "@upkeep/api/channel";
import type { Caller } from "@upkeep/api/infra/Schema";
import {
  Context,
  type Effect,
  type Option,
  type Scope,
  type Stream,
} from "effect";
import type { RpcClient, RpcClientError } from "effect/rpc";
import type { Socket } from "effect/socket";

/** Each call can also fail with `RpcClientError`: a call in flight when the link drops, or made while disconnected. */
export type WorkerClient = RpcClient.FromGroup<
  typeof WorkerRpcs,
  RpcClientError.RpcClientError
>;

export interface Change {
  readonly machine: MachineId;
  readonly connected: boolean;
}

export class Channel extends Context.Service<
  Channel,
  {
    /** Runs one worker connection until its link closes. The caller is the login verified on the upgrade. */
    readonly connect: (
      socket: Socket.Socket,
      caller: Caller,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** The machine's client, only while it's connected and said hello on this protocol. */
    readonly worker: (
      machine: MachineId,
    ) => Effect.Effect<Option.Option<WorkerClient>>;
    readonly connected: Effect.Effect<ReadonlyArray<MachineId>>;
    /** Every connect (after hello) and disconnect, for wakes and Inbox sends queued while a machine was away. */
    readonly changes: Stream.Stream<Change>;
  }
>()("@upkeep/server/machines/Channel") {}
