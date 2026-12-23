/** Revoking a token, the same from Settings as from the token itself. */
import type { TokenRef } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Effect } from "effect";
import { Files } from "../requests/Files.ts";

/** What the token attached to requests from home goes with it. */
export const revoke = Effect.fn("Tokens.revoke")(function* (ref: TokenRef) {
  const infra = yield* Infra.Service;
  const files = yield* Files;

  yield* infra.revokeToken(ref);
  yield* files.remove(ref.id);
});
