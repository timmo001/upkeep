/**
 * GitHub as the user: effect-gh's client built for the user's token
 * (`UserToken`), with a request GitHub answers with a 401 tried once more
 * after reading `gh`'s login again, and every failure mapped to
 * `GitHubUnavailable`. Attention's search and the Pull requests sheet go
 * through it, so neither holds a token of its own.
 */
import { GitHub, type GitHubError } from "@timmo001/effect-gh";
import { GitHubUnavailable } from "@upkeep/api/github/Schema";
import {
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { type ClientFactory, clientFactory, unavailable } from "./Api.ts";
import { UserToken } from "./UserToken.ts";

export class UserGitHub extends Context.Service<
  UserGitHub,
  {
    /** Whether a token was found, in the environment or in `gh`'s login. */
    readonly available: Effect.Effect<boolean>;
    /** The login the token belongs to. */
    readonly login: Effect.Effect<string, GitHubUnavailable>;
    /** Runs `use` with a client for the user's token. */
    readonly use: <A, R>(
      use: (github: GitHub["Service"]) => Effect.Effect<A, GitHubError, R>,
    ) => Effect.Effect<A, GitHubUnavailable, R>;
  }
>()("@upkeep/server/github/UserGitHub") {}

const Login = Schema.Struct({ login: Schema.String });

const refused = (error: GitHubError) =>
  Predicate.isTagged(error, "GitHubHttpError") && error.status === 401;

export const layer = Layer.effect(
  UserGitHub,
  Effect.gen(function* () {
    const tokens = yield* UserToken;
    const clientFor: ClientFactory = yield* clientFactory;

    const asked = yield* Ref.make<
      { readonly token: string; readonly login: string } | undefined
    >(undefined);

    const available = Effect.map(tokens.get, Option.isSome);

    const use: UserGitHub["Service"]["use"] = <A, R>(
      run: (github: GitHub["Service"]) => Effect.Effect<A, GitHubError, R>,
    ) =>
      Effect.gen(function* () {
        const first = yield* tokens.get;

        if (Option.isNone(first))
          return yield* new GitHubUnavailable({
            message: "The user's GitHub token isn't configured",
          });

        const attempt = (token: Redacted.Redacted) =>
          clientFor(token).pipe(Effect.flatMap(run));

        return yield* attempt(first.value).pipe(
          Effect.catchIf(refused, (error) =>
            tokens.reread.pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(error),
                  onSome: (next) =>
                    Redacted.value(next) === Redacted.value(first.value)
                      ? Effect.fail(error)
                      : attempt(next),
                }),
              ),
            ),
          ),
          Effect.catch(unavailable),
        );
      });

    const login = Effect.gen(function* () {
      const token = yield* tokens.get;
      const known = yield* Ref.get(asked);

      if (
        known !== undefined &&
        Option.isSome(token) &&
        known.token === Redacted.value(token.value)
      )
        return known.login;

      const found = yield* use((github) =>
        github.rest({ method: "GET", endpoint: "user" }, Login),
      );

      const now = yield* tokens.get;

      if (Option.isSome(now))
        yield* Ref.set(asked, {
          token: Redacted.value(now.value),
          login: found.login,
        });

      return found.login;
    });

    return UserGitHub.of({ available, login, use });
  }),
);
