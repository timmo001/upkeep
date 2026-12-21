/**
 * The RPC handlers for settings, the model profiles map and the recommendations
 * record. Anyone with a token may read them; changing the settings and
 * profiles is for the dashboard, the CLI, the plugin and workers, and the
 * recommendations are written by a worker's model-check (or the CLI or plugin).
 */
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const operatorsAndAgents = ["dashboard", "cli", "plugin", "worker"] as const;
const recommenders = ["worker", "plugin", "cli"] as const;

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
        requireScope(...operatorsAndAgents).pipe(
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
        requireScope(...operatorsAndAgents).pipe(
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
        requireScope(...recommenders).pipe(
          Effect.andThen(infra.setRecommendations(recommendations)),
        ),
    ),
  ),
);
