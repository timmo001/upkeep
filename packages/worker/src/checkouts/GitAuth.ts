/**
 * Where git gets a token from. `layerAmbient` gives none, so git uses the
 * machine's own credentials; the runtime provides it from W1's
 * `GitHubAccess` instead (`layerGitAuth`: the App token, falling back to the
 * machine's login). A token reaches git only through its environment, never
 * argv or disk.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Context, Effect, Layer, Option, type Redacted } from "effect";

export interface TokenRequest {
  readonly repo: RepoSlug;
  readonly use: "read" | "push";
}

export class GitAuth extends Context.Service<
  GitAuth,
  {
    readonly token: (
      input: TokenRequest,
    ) => Effect.Effect<Option.Option<Redacted.Redacted>>;
  }
>()("@upkeep/worker/checkouts/GitAuth") {}

export const layerAmbient = Layer.succeed(
  GitAuth,
  GitAuth.of({ token: () => Effect.succeed(Option.none()) }),
);
