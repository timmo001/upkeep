/**
 * The RPC handlers for tokens. `verify` answers for any caller, since it
 * only says who the secret given belongs to, and `whoami` only about the
 * caller; the rest are for the dashboard, the CLI, the plugin and workers. A
 * worker can't change a token between light and full.
 */
import { CoordinatorId } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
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
    "infra.countToken",
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const log = yield* Log;

      return Effect.fn("Tokens.handlers.countToken")(function* (ref) {
        yield* requireScope("dashboard");

        const token = yield* infra.countToken(ref);
        const { name } = yield* infra.whoami();

        yield* log.append({
          kind: "system",
          notable: true,
          level: "warn",
          text: `The sign-in “${token.name}” can now approve what's opened in your name, made to count from “${name}”`,
        });

        return token;
      });
    }),
  ),
  ServerRpcs.toLayerHandler(
    "infra.claimTokens",
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const log = yield* Log;
      const inbox = yield* Inbox;

      return Effect.fn("Tokens.handlers.claimTokens")(function* (input) {
        yield* requireScope("dashboard");

        const picked = yield* infra.claimTokens(input);
        const { name } = yield* infra.whoami();
        const text = `These sign-ins were said to be yours, from “${name}”, and can now approve what's opened in your name: ${picked.map((each) => `“${each.name}”`).join(", ")}. It isn't asked again while one of them can.`;

        yield* log.append({
          kind: "system",
          notable: true,
          level: "warn",
          text,
        });

        yield* inbox
          .send({
            subject: "Sign-ins that can approve",
            coordinator: CoordinatorId.make("general"),
            body: text,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Couldn't tell the Inbox", cause),
            ),
          );

        return picked;
      });
    }),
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
