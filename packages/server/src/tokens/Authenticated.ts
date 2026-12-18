/**
 * The `Authenticated` middleware for the RPC route: reads the bearer token
 * from the request's `authorization` header, verifies it through Infra and
 * provides `CurrentCaller` to the handler. `forCaller` is the same
 * middleware for a connection that was verified when it upgraded, such as a
 * worker's channel. `authenticate` is for the plain HTTP routes, which
 * check the token the same way.
 */
import { Authenticated, CurrentCaller } from "@upkeep/api/auth";
import * as Infra from "@upkeep/api/infra/Service";
import {
  type Caller,
  type TokenScope,
  Unauthorized,
} from "@upkeep/api/infra/Schema";
import { authHeader } from "@upkeep/api/protocol";
import { Effect, Layer, Option, Redacted } from "effect";
import { Headers } from "effect/http";

const bearerPattern = /^Bearer (\S+)$/i;

/** The caller a request's `authorization` header names, or `Unauthorized`. */
export const authenticate = Effect.fn("Authenticated.authenticate")(function* (
  authorization: string | undefined,
) {
  const secret = authorization?.match(bearerPattern)?.[1];

  if (secret === undefined)
    return yield* new Unauthorized({ message: "Missing bearer token" });

  const infra = yield* Infra.Service;

  return yield* infra.verify({ secret: Redacted.make(secret) });
});

/** The caller of a plain HTTP request, when its token's scope is one of these. */
export const authorize = Effect.fn("Authenticated.authorize")(function* (
  headers: Headers.Headers,
  ...scopes: ReadonlyArray<TokenScope>
) {
  const caller = yield* authenticate(
    Option.getOrUndefined(Headers.get(headers, authHeader)),
  );

  if (!scopes.includes(caller.scope))
    return yield* new Unauthorized({
      message: `A ${caller.scope} token can't do this`,
    });

  return caller;
});

export const layer = Layer.effect(
  Authenticated,
  Effect.gen(function* () {
    const infra = yield* Infra.Service;

    return Authenticated.of((effect, options) =>
      authenticate(
        Option.getOrUndefined(Headers.get(options.headers, authHeader)),
      ).pipe(
        Effect.provideService(Infra.Service, infra),
        Effect.flatMap((caller) =>
          Effect.provideService(effect, CurrentCaller, caller),
        ),
      ),
    );
  }),
);

export const forCaller = (caller: Caller) =>
  Layer.succeed(
    Authenticated,
    Authenticated.of((effect) =>
      Effect.provideService(effect, CurrentCaller, caller),
    ),
  );
