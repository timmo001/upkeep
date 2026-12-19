/**
 * The GitHub App's installation tokens: signs the App's JWT, finds the
 * installation for a repository's owner, and mints a token with the
 * permissions a use needs. Tokens are cached per installation and use until
 * five minutes before they expire. A server without an App has no
 * installation for any repository, so a worker uses its machine's login, as
 * it does for a repository the App isn't installed on. Time comes from
 * `Clock`, so a test can move it.
 */
import { createSign } from "node:crypto";
import {
  GitHubUnavailable,
  NoInstallation,
  type Token,
  type TokenRequest,
} from "@upkeep/api/github/Schema";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { type ClientFactory, clientFactory, unavailable } from "./Api.ts";
import { GitHubConfig } from "./config.ts";

type Use = TokenRequest["use"];

const permissionsOf: Record<Use, Record<string, string>> = {
  read: {
    contents: "read",
    metadata: "read",
    pull_requests: "read",
    issues: "read",
  },
  push: { contents: "write", workflows: "write" },
  comment: { issues: "write", pull_requests: "write" },
  review: { pull_requests: "write" },
  labels: { issues: "write", pull_requests: "read" },
};

const refreshBefore = 5 * 60 * 1000;

const base64url = (input: string | Buffer) =>
  Buffer.from(input).toString("base64url");

const Installation = Schema.Struct({ id: Schema.Int });

const Minted = Schema.Struct({
  token: Schema.String,
  expires_at: Schema.String,
});

interface Cached {
  readonly token: Redacted.Redacted;
  readonly expiresAt: DateTime.Utc;
}

export class AppTokens extends Context.Service<
  AppTokens,
  {
    readonly token: (
      input: TokenRequest,
    ) => Effect.Effect<Token, NoInstallation | GitHubUnavailable>;
  }
>()("@upkeep/server/github/AppTokens") {}

export const layer = Layer.effect(
  AppTokens,
  Effect.gen(function* () {
    const config = yield* GitHubConfig;
    const clientFor: ClientFactory = yield* clientFactory;

    const installations = yield* Ref.make<ReadonlyMap<string, number>>(
      new Map(),
    );

    const tokens = yield* Ref.make<ReadonlyMap<string, Cached>>(new Map());

    const jwt = (app: {
      readonly id: string;
      readonly privateKey: Redacted.Redacted;
    }) =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const signing = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(
          JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: app.id }),
        )}`;

        const signature = yield* Effect.try({
          try: () =>
            createSign("RSA-SHA256")
              .update(signing)
              .sign(Redacted.value(app.privateKey).replaceAll("\\n", "\n")),
          catch: () =>
            new GitHubUnavailable({
              message: "The GitHub App's private key couldn't sign",
            }),
        });

        return Redacted.make(`${signing}.${base64url(signature)}`);
      });

    const token = Effect.fn("AppTokens.token")(function* (
      input: TokenRequest,
    ): Effect.fn.Return<Token, NoInstallation | GitHubUnavailable> {
      const app = config.app;

      if (Option.isNone(app))
        return yield* new NoInstallation({ repo: input.repo });

      const [owner, name] = input.repo.split("/");
      const asApp = yield* clientFor(yield* jwt(app.value));

      const known = (yield* Ref.get(installations)).get(input.repo);

      const installation =
        known ??
        (yield* asApp
          .rest(
            { method: "GET", endpoint: `repos/${owner}/${name}/installation` },
            Installation,
          )
          .pipe(
            Effect.map((found) => found.id),
            Effect.catchTags({
              GitHubDecodeError: unavailable,
              GitHubFileError: unavailable,
              GitHubGraphQLError: unavailable,
              GitHubInvalidOptionsError: unavailable,
              GitHubNetworkError: unavailable,
              GitHubTimeoutError: unavailable,
            }),
            Effect.catchTag(
              "GitHubHttpError",
              (
                error,
              ): Effect.Effect<never, NoInstallation | GitHubUnavailable> =>
                error.status === 404
                  ? Effect.fail(new NoInstallation({ repo: input.repo }))
                  : unavailable(error),
            ),
          ));

      yield* Ref.update(installations, (all) =>
        new Map(all).set(input.repo, installation),
      );

      const key = `${installation}:${input.use}`;
      const now = yield* Clock.currentTimeMillis;
      const cached = (yield* Ref.get(tokens)).get(key);

      if (
        cached !== undefined &&
        DateTime.toEpochMillis(cached.expiresAt) - refreshBefore > now
      )
        return { token: cached.token, expiresAt: cached.expiresAt };

      const minted = yield* asApp
        .rest(
          {
            method: "POST",
            endpoint: `app/installations/${installation}/access_tokens`,
            body: { permissions: permissionsOf[input.use] },
          },
          Minted,
        )
        .pipe(Effect.catch(unavailable));

      const expiresAt = yield* DateTime.make(minted.expires_at).pipe(
        Option.match({
          onNone: () =>
            Effect.fail(
              new GitHubUnavailable({
                message: "GitHub's token had no valid expiry",
              }),
            ),
          onSome: Effect.succeed,
        }),
      );

      const fresh = { token: Redacted.make(minted.token), expiresAt };

      yield* Ref.update(tokens, (all) => new Map(all).set(key, fresh));

      return fresh;
    });

    return AppTokens.of({ token });
  }),
);
