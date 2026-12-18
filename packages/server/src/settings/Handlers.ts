/**
 * The RPC handlers for settings and the model profiles map. Anyone with a
 * token may read them; changing them is for the dashboard and the CLI.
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
        requireScope("dashboard", "cli").pipe(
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
        requireScope("dashboard", "cli").pipe(
          Effect.andThen(infra.setProfiles(profiles)),
        ),
    ),
  ),
);
