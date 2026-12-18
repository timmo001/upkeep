/** The RPC handlers for backups, for the dashboard and the CLI. */
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.backups",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () =>
        requireScope("dashboard", "cli").pipe(Effect.andThen(infra.backups())),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.backup",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () =>
        requireScope("dashboard", "cli").pipe(Effect.andThen(infra.backup())),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.checkRestore",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (ref) =>
        requireScope("dashboard", "cli").pipe(
          Effect.andThen(infra.checkRestore(ref)),
        ),
    ),
  ),
);
