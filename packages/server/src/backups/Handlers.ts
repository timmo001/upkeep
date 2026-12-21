/** The RPC handlers for backups, for the dashboard, the CLI and workers. */
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const operators = requireScope("dashboard", "cli", "worker");

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.backups",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => operators.pipe(Effect.andThen(infra.backups())),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.backup",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => operators.pipe(Effect.andThen(infra.backup())),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.checkRestore",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (ref) =>
        operators.pipe(Effect.andThen(infra.checkRestore(ref))),
    ),
  ),
);
