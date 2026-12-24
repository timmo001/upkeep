/**
 * The RPC handlers for tokens. `verify` answers for any caller, since it
 * only says who the secret given belongs to, and `whoami` only about the
 * caller; the rest are for the dashboard, the CLI, the plugin and workers. A
 * worker can't change a token between light and full.
 */
import { Unauthorized } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { Files } from "../requests/Files.ts";
import { revoke } from "./revoke.ts";
import { requireScope } from "./scope.ts";

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.tokens",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () =>
        requireScope("dashboard", "cli", "plugin", "worker").pipe(
          Effect.andThen(infra.tokens()),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.issueToken",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (token) =>
        requireScope("dashboard", "cli", "plugin", "worker").pipe(
          Effect.andThen(infra.issueToken(token)),
        ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.revokeToken",
    Effect.map(
      Effect.all([Effect.service(Infra.Service), Effect.service(Files)]),
      ([infra, files]) =>
        (ref) =>
          requireScope("dashboard", "cli", "plugin", "worker").pipe(
            Effect.andThen(revoke(ref)),
            Effect.provideService(Infra.Service, infra),
            Effect.provideService(Files, files),
          ),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setTokenScope",
    Effect.map(Effect.service(Infra.Service), (infra) =>
      Effect.fn("Tokens.handlers.setTokenScope")(function* (change) {
        const caller = yield* requireScope("dashboard", "cli", "plugin");

        if (change.id === caller.token && change.scope === "light")
          return yield* new Unauthorized({
            message: "A token can't make itself light",
          });

        return yield* infra.setTokenScope(change);
      }),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.whoami",
    Effect.map(Effect.service(Infra.Service), (infra) => () => infra.whoami()),
  ),
  ServerRpcs.toLayerHandler(
    "infra.verify",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (secret) => infra.verify(secret),
    ),
  ),
);
