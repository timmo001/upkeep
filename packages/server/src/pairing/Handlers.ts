/**
 * The RPC handlers for pairing. Starting one is for the dashboard, the CLI,
 * the plugin and workers; completing one is open to any caller here, and a new
 * device with no token yet does it over `POST /api/pairing/complete` instead.
 */
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.startPairing",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (pairing) =>
        requireScope("dashboard", "cli", "plugin", "worker").pipe(
          Effect.andThen(infra.startPairing(pairing)),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.completePairing",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (pairing) => infra.completePairing(pairing),
    ),
  ),
);
