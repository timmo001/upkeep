/**
 * The RPC handlers for tokens. `verify` answers for any caller, since it
 * only says who the secret given belongs to; the rest are for the dashboard,
 * the CLI and workers.
 */
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "./scope.ts";

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.tokens",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () =>
        requireScope("dashboard", "cli", "worker").pipe(
          Effect.andThen(infra.tokens()),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.issueToken",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (token) =>
        requireScope("dashboard", "cli", "worker").pipe(
          Effect.andThen(infra.issueToken(token)),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.revokeToken",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (ref) =>
        requireScope("dashboard", "cli", "worker").pipe(
          Effect.andThen(infra.revokeToken(ref)),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.verify",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (secret) => infra.verify(secret),
    ),
  ),
);
