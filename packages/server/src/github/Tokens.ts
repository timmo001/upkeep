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
import { CoordinatorId } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  GitHubUnavailable,
  NoInstallation,
  notGrantedPhrase,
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
import { type AppConfig, GitHubConfig } from "./config.ts";

type Use = TokenRequest["use"];

const permissionsOf: Record<Use, Record<string, string>> = {
  read: {
    contents: "read",
    metadata: "read",
    pull_requests: "read",
    issues: "read",
  },
  ci: { actions: "read", contents: "read", metadata: "read" },
  push: { contents: "write", workflows: "write" },
  comment: { issues: "write", pull_requests: "write" },
  review: { pull_requests: "write" },
  labels: { issues: "write", pull_requests: "read" },
};

const refreshBefore = 5 * 60 * 1000;

/** GitHub's refusal to mint a token for permissions the installation hasn't been granted. */
const notGranted = /not granted to this installation/i;

const describe = (use: Use) =>
  Object.entries(permissionsOf[use])
    .map(([name, level]) => `${name}: ${level}`)
    .join(", ");

const base64url = (input: string | Buffer) =>
  Buffer.from(input).toString("base64url");

const Installation = Schema.Struct({ id: Schema.Int });

const Minted = Schema.Struct({
  token: Schema.String,
  expires_at: Schema.String,
});

const App = Schema.Struct({ slug: Schema.String });

const Installations = Schema.Array(Installation);

const BotUser = Schema.Struct({ id: Schema.Int, login: Schema.String });

interface Cached {
  readonly token: Redacted.Redacted;
  readonly expiresAt: DateTime.Utc;
}

/** Why the App's key couldn't sign: an OpenSSL code, never any of the key. */
export class AppKeyError extends Schema.TaggedError<AppKeyError>()(
  "AppKeyError",
  { reason: Schema.String },
) {}

const decodeCode = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.String }),
);

/** The App's own JWT, signed with its key (PEM, as `config.ts` leaves it). */
export const signAppJwt = (app: AppConfig) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

    const signing = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(
      JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: app.id }),
    )}`;

    const signature = yield* Effect.try({
      try: () =>
        createSign("RSA-SHA256")
          .update(signing)
          .sign(Redacted.value(app.privateKey)),
      catch: (error) =>
        new AppKeyError({
          reason: Option.match(decodeCode(error), {
            onNone: () => "not a usable RSA private key",
            onSome: ({ code }) => `not a usable RSA private key: ${code}`,
          }),
        }),
    });

    return Redacted.make(`${signing}.${base64url(signature)}`);
  });

/** What the App key's held failure is about, so a repeat replaces it and a clean start withdraws it. */
const keySubject = "github-app-key";

const machines = CoordinatorId.make("machines");

/**
 * Signs a test JWT when the server starts, so a key that can't sign is said
 * so then, in the log and as one failure held on Machines, not at the first
 * token a worker asks for. A repeat supersedes the open one, a start where
 * the key signs withdraws it, and a later incident opens a new one. Does
 * nothing without an App.
 */
export const layerStartCheck = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* GitHubConfig;
    const held = yield* Held;

    if (Option.isNone(config.app)) return;

    yield* signAppJwt(config.app.value).pipe(
      Effect.flatMap(() =>
        Effect.gen(function* () {
          yield* Effect.logInfo(
            "The GitHub App's key signs, so App tokens are on",
          );

          const open = yield* held.list({
            coordinator: machines,
            kinds: ["failure"],
            states: ["open"],
          });

          for (const item of open)
            if (item.about.subject === keySubject)
              yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
        }),
      ),
      Effect.catchTag("AppKeyError", (error) =>
        Effect.gen(function* () {
          const title = `GitHub App key can't sign: ${error.reason}`;

          yield* Effect.logError(title);

          yield* held.hold({
            kind: "failure",
            coordinator: machines,
            title,
            summary:
              "UPKEEP_GITHUB_APP_PRIVATE_KEY on the server isn't a PEM private key, or the PEM in base64. Until it's fixed, no installation token can be made, so workers use their machines' logins.",
            choices: [],
            about: { subject: keySubject },
          });
        }),
      ),
    );
  }),
);

export class AppTokens extends Context.Service<
  AppTokens,
  {
    readonly token: (
      input: TokenRequest,
    ) => Effect.Effect<Token, NoInstallation | GitHubUnavailable>;
    /** The App's bot as a `Co-authored-by` value, read from GitHub once. */
    readonly coAuthor: () => Effect.Effect<string, GitHubUnavailable>;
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

    const jwt = (app: AppConfig) =>
      signAppJwt(app).pipe(
        Effect.mapError(
          (error) =>
            new GitHubUnavailable({
              message: `The GitHub App's private key couldn't sign (${error.reason})`,
            }),
        ),
      );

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
        .pipe(
          Effect.catchTags({
            GitHubDecodeError: unavailable,
            GitHubFileError: unavailable,
            GitHubGraphQLError: unavailable,
            GitHubInvalidOptionsError: unavailable,
            GitHubNetworkError: unavailable,
            GitHubTimeoutError: unavailable,
            GitHubHttpError: (error) =>
              error.status === 422 && notGranted.test(error.message)
                ? Effect.fail(
                    new GitHubUnavailable({
                      message: `The GitHub App's ${notGrantedPhrase} all the permissions a ${input.use} token asks for (${describe(input.use)}): approve what's missing in the App's permissions on GitHub (HTTP 422: ${error.message})`,
                    }),
                  )
                : unavailable(error),
          }),
        );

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

    const bot = yield* Ref.make(Option.none<string>());

    // The App's JWT reads its slug. Its bot account's id, which GitHub's
    // noreply address needs, takes an installation's token: any one will do.
    const coAuthor = Effect.fn("AppTokens.coAuthor")(function* () {
      const known = yield* Ref.get(bot);

      if (Option.isSome(known)) return known.value;

      const app = config.app;

      if (Option.isNone(app))
        return yield* new GitHubUnavailable({
          message: "The server has no GitHub App",
        });

      const asApp = yield* clientFor(yield* jwt(app.value));

      const { slug } = yield* asApp
        .rest({ method: "GET", endpoint: "app" }, App)
        .pipe(Effect.catch(unavailable));

      const [installation] = yield* asApp
        .rest({ method: "GET", endpoint: "app/installations" }, Installations)
        .pipe(Effect.catch(unavailable));

      if (installation === undefined)
        return yield* new GitHubUnavailable({
          message: "The GitHub App isn't installed anywhere",
        });

      const minted = yield* asApp
        .rest(
          {
            method: "POST",
            endpoint: `app/installations/${installation.id}/access_tokens`,
            body: { permissions: { metadata: "read" } },
          },
          Minted,
        )
        .pipe(Effect.catch(unavailable));

      const asInstallation = yield* clientFor(Redacted.make(minted.token));

      const user = yield* asInstallation
        .rest(
          {
            method: "GET",
            endpoint: `users/${encodeURIComponent(`${slug}[bot]`)}`,
          },
          BotUser,
        )
        .pipe(Effect.catch(unavailable));

      const found = `${user.login} <${user.id}+${user.login}@users.noreply.github.com>`;

      yield* Ref.set(bot, Option.some(found));

      return found;
    });

    return AppTokens.of({ token, coAuthor });
  }),
);
