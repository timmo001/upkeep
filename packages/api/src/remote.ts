/**
 * Builds a service's `layerRemote` from its RPC group: the same interface the
 * server's `layerSql` gives, answered over the RPC protocol the caller
 * provides. Each `layerRemote` makes its client from the group with the
 * `Authenticated` middleware, as the server serves it, so a refused token or
 * scope arrives decoded as `Unauthorized` rather than as a schema failure.
 *
 * A transport failure (the server unreachable, a dropped socket) and a
 * refusal are defects here, not one of the service's typed errors, so the
 * interface is the same on both sides: the server's own layer never refuses
 * itself. The defect is the decoded `Unauthorized` itself, which
 * `unauthorized` finds; the CLI, plugin and dashboard catch both at their
 * edge, to say the server can't be reached or to pair again.
 */
import { Cause, Effect, Option, Stream } from "effect";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { Unauthorized } from "./infra/Schema.ts";

/** Turns a call's transport failure and refusal into defects. */
export const call = <A, E extends { readonly _tag: string }, R>(
  self: Effect.Effect<A, E | RpcClientError | Unauthorized, R>,
) => self.pipe(Effect.catchTag(["RpcClientError", "Unauthorized"], Effect.die));

/**
 * Turns only a call's transport failure into a defect, keeping
 * `Unauthorized` typed: for `infra.verify`, whose answer is `Unauthorized`.
 */
export const callKeepingUnauthorized = <
  A,
  E extends { readonly _tag: string },
  R,
>(
  self: Effect.Effect<A, E | RpcClientError, R>,
) => self.pipe(Effect.catchTag("RpcClientError", Effect.die));

/** Turns a stream's transport failure and refusal into defects. */
export const stream = <A, E extends { readonly _tag: string }, R>(
  self: Stream.Stream<A, E | RpcClientError | Unauthorized, R>,
) => self.pipe(Stream.catchTag(["RpcClientError", "Unauthorized"], Stream.die));

/** The `Unauthorized` a remote call died with, if that's why it failed. */
export const unauthorized = (
  cause: Cause.Cause<unknown>,
): Option.Option<Unauthorized> =>
  Option.fromNullishOr(
    cause.reasons
      .filter(Cause.isDieReason)
      .map((reason) => reason.defect)
      .find((defect) => defect instanceof Unauthorized),
  );
