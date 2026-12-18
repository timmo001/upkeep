/**
 * What a handler asks of the caller, from the `CurrentCaller` the
 * `Authenticated` middleware provides. Every handler refuses with
 * `Unauthorized`, the middleware's own error, so each tag in `ServerRpcs`
 * already carries it.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import type { MachineId } from "@upkeep/api/ids";
import { type TokenScope, Unauthorized } from "@upkeep/api/infra/Schema";
import { Effect } from "effect";

/** The caller, when its token's scope is one of these. */
export const requireScope = (...scopes: ReadonlyArray<TokenScope>) =>
  Effect.gen(function* () {
    const caller = yield* CurrentCaller;

    if (!scopes.includes(caller.scope))
      return yield* new Unauthorized({
        message: `A ${caller.scope} token can't do this`,
      });

    return caller;
  });

/** The caller, when it's the worker for exactly this machine. */
export const requireMachine = (machine: MachineId) =>
  Effect.gen(function* () {
    const caller = yield* requireScope("worker");

    if (caller.machine !== machine)
      return yield* new Unauthorized({
        message: `This token is for another machine than ${machine}`,
      });

    return caller;
  });
