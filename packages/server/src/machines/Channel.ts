/**
 * The server's end of the worker channel, as one service for Sessions, Runs
 * and the Inbox to call workers through: each connected, hello'd machine's
 * `WorkerRpcs` client, and a stream of machines connecting and dropping.
 * `Sql.ts` builds it beside `Machines.Service` from one shared state.
 *
 * Each connection serves the group it's given with the handlers in the
 * connecting effect's context, not ones captured when the layer builds:
 * the server's handlers include services such as Runs that call workers
 * through this one, so the channel can't wait for them.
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
import type { Rpc, RpcClient, RpcClientError, RpcGroup } from "effect/rpc";
import type { Socket } from "effect/socket";

/** Each call can also fail with `RpcClientError`: a call in flight when the link drops, or made while disconnected. */
export type WorkerClient = RpcClient.FromGroup<
  typeof WorkerRpcs,
  RpcClientError.RpcClientError
>;

/** What serving `Rpcs` on a connection needs: its handlers and middleware, the latter replaced by the login verified on the upgrade. */
export type Served<Rpcs extends Rpc.Any> =
  Rpc.ToHandler<Rpcs> | Rpc.ServicesServer<Rpcs> | Rpc.Middleware<Rpcs>;

export interface Change {
  readonly machine: MachineId;
  readonly connected: boolean;
}

export class Channel extends Context.Service<
  Channel,
  {
    /** Runs one worker connection until its link closes, serving `group` to it. The caller is the login verified on the upgrade. */
    readonly connect: <Rpcs extends Rpc.Any>(
      group: RpcGroup.RpcGroup<Rpcs>,
      socket: Socket.Socket,
      caller: Caller,
    ) => Effect.Effect<void, never, Scope.Scope | Served<Rpcs>>;
    /** The machine's client, only while it's connected and said hello on this protocol. */
    readonly worker: (
      machine: MachineId,
    ) => Effect.Effect<Option.Option<WorkerClient>>;
    readonly connected: Effect.Effect<ReadonlyArray<MachineId>>;
    /** Every connect (after hello) and disconnect, for wakes and Inbox sends queued while a machine was away. */
    readonly changes: Stream.Stream<Change>;
  }
>()("@upkeep/server/machines/Channel") {}
