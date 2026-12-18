/**
 * Builds a service's `layerRemote` from its RPC group: the same interface the
 * server's `layerSql` gives, answered over the RPC protocol the caller
 * provides. A transport failure (the server unreachable, a dropped socket) is
 * a defect here, not one of the service's typed errors, so the interface is
 * the same on both sides; the CLI, plugin and dashboard catch it at their
 * edge and say the server can't be reached.
 */
import { Effect, Stream } from "effect";
import type { RpcClientError } from "effect/rpc/RpcClientError";

/** Turns a call's transport failure into a defect. */
export const call = <A, E extends { readonly _tag: string }, R>(
  self: Effect.Effect<A, E | RpcClientError, R>,
) => self.pipe(Effect.catchTag("RpcClientError", Effect.die));

/** Turns a stream's transport failure into a defect. */
export const stream = <A, E extends { readonly _tag: string }, R>(
  self: Stream.Stream<A, E | RpcClientError, R>,
) => self.pipe(Stream.catchTag("RpcClientError", Stream.die));
