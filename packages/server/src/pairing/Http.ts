/**
 * Pairing over plain HTTP, since a new device has no token yet. Starting
 * one needs a dashboard token; completing one needs none, and answers the
 * new token with its secret, once. A malformed body is a 400, a missing or
 * wrong token a 401, a code that's unknown, used or out of time a 410, and one
 * for a scope the device didn't name in `scopes` a 409.
 */
import {
  CompletePairing,
  IssuedToken,
  Pairing,
  StartPairing,
} from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { pairingPaths } from "@upkeep/api/protocol";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";

const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status });

const start = HttpRouter.add(
  "POST",
  pairingPaths.start,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const infra = yield* Infra.Service;

    yield* authorize(request.headers, "dashboard");

    const input = yield* HttpServerRequest.schemaBodyJson(StartPairing);

    return yield* HttpServerResponse.schemaJson(Pairing)(
      yield* infra.startPairing(input),
    );
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
      SchemaError: () => Effect.succeed(refused(400, "Invalid request body")),
      HttpServerError: () =>
        Effect.succeed(refused(400, "Invalid request body")),
    }),
    Effect.orDie,
  ),
);

const complete = HttpRouter.add(
  "POST",
  pairingPaths.complete,
  Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const input = yield* HttpServerRequest.schemaBodyJson(CompletePairing);

    return yield* HttpServerResponse.schemaJson(IssuedToken)(
      yield* infra.completePairing(input),
    );
  }).pipe(
    Effect.catchTags({
      PairingExpired: () =>
        Effect.succeed(refused(410, "That pairing code has expired")),
      PairingWrongKind: () =>
        Effect.succeed(
          refused(409, "That pairing code is for another kind of device"),
        ),
      SchemaError: () => Effect.succeed(refused(400, "Invalid request body")),
      HttpServerError: () =>
        Effect.succeed(refused(400, "Invalid request body")),
    }),
    Effect.orDie,
  ),
);

export const routes = Layer.mergeAll(start, complete);
