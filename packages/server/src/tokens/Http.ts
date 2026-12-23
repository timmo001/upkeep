/**
 * `DELETE /api/tokens/self`: an integration or a light user's device revoking
 * its own token, so removing it there leaves nothing behind here. A 204; a
 * token that's already gone is a 401, and another kind's a 403.
 */
import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { answerFor, refused } from "./plain.ts";
import { revoke } from "./revoke.ts";

export const ownTokenPath = "/api/tokens/self";

export const routes = HttpRouter.add(
  "DELETE",
  ownTokenPath,
  answerFor(["home-assistant", "light"], (caller) =>
    revoke({ id: caller.token }).pipe(
      Effect.as(HttpServerResponse.empty()),
      // Revoked elsewhere since it was looked up
      Effect.catchTag("TokenNotFound", () =>
        Effect.succeed(refused(401, "Unknown token")),
      ),
    ),
  ),
);
