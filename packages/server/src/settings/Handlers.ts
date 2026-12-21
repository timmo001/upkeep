/**
 * The RPC handlers for settings, the model profiles map and the recommendations
 * record. Anyone with a token may read them; changing the settings and
 * profiles is for the dashboard, the CLI and workers, and the recommendations
 * are written by a worker's model-check (or the CLI).
 */
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.settings",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => infra.settings(),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setSettings",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (settings) =>
        requireScope("dashboard", "cli", "worker").pipe(
          Effect.andThen(infra.setSettings(settings)),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.profiles",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => infra.profiles(),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setProfiles",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (profiles) =>
        requireScope("dashboard", "cli", "worker").pipe(
          Effect.andThen(infra.setProfiles(profiles)),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.recommendations",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => infra.recommendations(),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setRecommendations",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (recommendations) =>
        requireScope("worker", "cli").pipe(
          Effect.andThen(infra.setRecommendations(recommendations)),
        ),
    ),
  ),
);
