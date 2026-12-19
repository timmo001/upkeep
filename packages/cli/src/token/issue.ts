/**
 * `upkeep token issue`: the first token, minted on the server's own host
 * before anything can pair. It opens the store in `UPKEEP_STATE_DIR`
 * directly (a new folder gets the baseline), issues through the server's
 * own `Tokens.make` and `Secrets`, and returns the secret once. There's no
 * running server and no RPC: the server reads tokens from the store on every
 * call, so the token works at once. Only the scopes a person holds are
 * issued; a worker pairs, as its token names its machine.
 */
import type { IssuedToken } from "@upkeep/api/infra/Schema";
import * as ServerConfig from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import * as Tokens from "@upkeep/server/tokens/Tokens";
import { Effect, Layer, Schema } from "effect";

export const firstScopes = ["dashboard", "cli"] as const;

export class ScopeRefused extends Schema.TaggedError<ScopeRefused>()(
  "ScopeRefused",
  { scope: Schema.String, message: Schema.String },
) {}

export class NameRefused extends Schema.TaggedError<NameRefused>()(
  "NameRefused",
  { message: Schema.String },
) {}

const isName = Schema.is(Schema.NonEmptyString);

export const issueFirst = Effect.fn("token.issueFirst")(function* (input: {
  readonly scope: string;
  readonly name: string;
}) {
  const scope = firstScopes.find((each) => each === input.scope);

  // Refused before the store is opened, so nothing is written
  if (scope === undefined)
    return yield* new ScopeRefused({
      scope: input.scope,
      message: `A ${input.scope} token can't be issued here: this makes only ${firstScopes.join(" or ")} tokens, and a worker or plugin token comes from pairing`,
    });

  if (!isName(input.name.trim()))
    return yield* new NameRefused({
      message: "A token needs a name: pass --name with something to call it",
    });

  const name = input.name.trim();

  return yield* Effect.gen(function* () {
    const tokens = yield* Tokens.make;

    return (yield* tokens.issueToken({
      name,
      scope,
    })) satisfies IssuedToken;
  }).pipe(Effect.provide(Store.layer));
});

/** What the command runs on: the secrets and the store's folder, from `UPKEEP_STATE_DIR` alone. */
export const layer = Layer.merge(Secrets.layer, ServerConfig.layerStore);
