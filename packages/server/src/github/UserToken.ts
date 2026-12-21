/**
 * The user's own GitHub token, which Attention and the Pull requests sheet
 * use to act as the user (an App token can't see what's assigned to them, or
 * review, merge and comment as them). `UPKEEP_GITHUB_USER_TOKEN` when it's
 * set, else the server machine's `gh` login, from `gh auth token`: read once
 * at start and again when GitHub answers a request with a 401, since a login
 * can be refreshed or changed under a running server. The environment's value
 * never changes, so it's never read again. The token stays redacted.
 */
import { Auth } from "@timmo001/effect-gh";
import { Gh } from "@timmo001/effect-gh/cli";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
} from "effect";
import { GitHubConfig } from "./config.ts";

export class UserToken extends Context.Service<
  UserToken,
  {
    /** The token as last read, none when neither the environment nor `gh` has one. */
    readonly get: Effect.Effect<Option.Option<Redacted.Redacted>>;
    /** Reads `gh`'s login again, after GitHub refused the token; the environment's token comes back as it was. */
    readonly reread: Effect.Effect<Option.Option<Redacted.Redacted>>;
  }
>()("@upkeep/server/github/UserToken") {}

const giveUpAfter = Duration.seconds(10);

/** `gh auth token`'s output, or none when `gh` isn't there, isn't logged in or takes too long. */
const askGh = (gh: Gh["Service"]) =>
  Auth.Token.fromGhCli().pipe(
    Effect.provideService(Gh, gh),
    Effect.timeout(giveUpAfter),
    Effect.map((token) =>
      Redacted.value(token) === "" ? Option.none() : Option.some(token),
    ),
    Effect.catchCause(() => Effect.succeed(Option.none<Redacted.Redacted>())),
  );

/** The environment's token, else `gh`'s login. */
export const layer = Layer.effect(
  UserToken,
  Effect.gen(function* () {
    const config = yield* GitHubConfig;
    const gh = yield* Gh;

    const read =
      Option.isSome(config.userToken) || !config.ghLogin
        ? Effect.succeed(config.userToken)
        : askGh(gh);

    const kept = yield* Ref.make(yield* read);

    return UserToken.of({
      get: Ref.get(kept),
      reread: read.pipe(Effect.tap((token) => Ref.set(kept, token))),
    });
  }),
);

/** Only the environment's token, for tests and anywhere no `gh` is wanted. */
export const layerEnv = Layer.effect(
  UserToken,
  Effect.gen(function* () {
    const config = yield* GitHubConfig;

    return UserToken.of({
      get: Effect.succeed(config.userToken),
      reread: Effect.succeed(config.userToken),
    });
  }),
);
