/**
 * GitHub for steps: an `@timmo001/effect-gh` client per repository and use,
 * signed with the token the server hands out for it (`github.token`), or with
 * the machine's own login when the server has no installation for the
 * repository or when a step asks for it (`asUser`: notifications, code
 * search, which an installation token can't read). Each request reads the
 * token current when it's sent, so a long run carries on past the hour an App
 * token lasts, and tokens are reused until five minutes before they expire.
 * Git gets the same tokens, as W4's `GitAuth` (`layerGitAuth`).
 */
import {
  Auth,
  GitHub,
  type GitHubError,
  GitHubNetworkError,
  type Interface as GitHubInterface,
  isRateLimited,
  layerHttpClient,
} from "@timmo001/effect-gh";
import { Gh, layer as ghLayer } from "@timmo001/effect-gh/cli";
import { Service as GitHubService } from "@upkeep/api/github/Service";
import { isNotGranted, type TokenRequest } from "@upkeep/api/github/Schema";
import type { RepoSlug } from "@upkeep/api/ids";
import { StepFailed } from "@upkeep/api/steps";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { GitAuth } from "../checkouts/GitAuth.ts";

export type Use = TokenRequest["use"];

const refreshBefore = 5 * 60_000;

/** The machine's tokens are read again every few minutes, in case `gh` was signed in to another account. */
const machineFor = 5 * 60_000;

const requestTimeout = "2 minutes";

/** A token couldn't be read, so the request never left the machine and says nothing about GitHub. */
export class TokenUnavailable extends Schema.TaggedError<TokenUnavailable>()(
  "TokenUnavailable",
  { cause: Schema.Defect() },
) {
  override get message() {
    const why = Predicate.isError(this.cause)
      ? this.cause.message
      : String(this.cause);

    return `Couldn't get a GitHub token${why === "" ? "" : `: ${why}`}`;
  }
}

/** The token failure behind a GitHub request that never left the worker. */
export const tokenFailure = (error: GitHubError) =>
  error instanceof GitHubNetworkError &&
  HttpClientError.isHttpClientError(error.cause) &&
  Predicate.isTagged(error.cause.reason, "TransportError") &&
  error.cause.reason.cause instanceof TokenUnavailable
    ? Option.some(error.cause.reason.cause)
    : Option.none<TokenUnavailable>();

/** A token GitHub won't make because the App isn't granted what it asks for. */
export const notGranted = (token: TokenUnavailable) =>
  Predicate.isTagged(token.cause, "GitHubUnavailable") &&
  Predicate.hasProperty(token.cause, "message") &&
  Predicate.isString(token.cause.message) &&
  isNotGranted(token.cause.message);

export const reasonOf = (error: GitHubError) => {
  if (Predicate.isTagged(error, "GitHubHttpError"))
    return `GitHub: ${error.message} (HTTP ${error.status})`;

  if (Predicate.isTagged(error, "GitHubTimeoutError"))
    return `GitHub: timed out after ${Math.round(error.timeoutMs / 1000)} s`;

  if (Predicate.isTagged(error, "GitHubGraphQLError"))
    return `GitHub: ${error.errors.map(({ message }) => message).join("; ")}`;

  return Option.match(tokenFailure(error), {
    onNone: () => "GitHub: couldn't connect",
    onSome: (token) => token.message,
  });
};

/**
 * A GitHub failure as the step's: a rate limit, a 5xx, a timeout or a lost
 * connection is transient, so the executor retries it after a wait; anything
 * else (a 404, a refused token, a bad query, an installation not granted what
 * a token asks for) fails the step at once.
 */
export const githubFailure = (step: string, error: GitHubError) =>
  new StepFailed({
    step,
    message: reasonOf(error),
    transient: Predicate.isTagged(error, "GitHubHttpError")
      ? isRateLimited(error) || error.status >= 500
      : Predicate.isTagged(error, "GitHubTimeoutError") ||
          Predicate.isTagged(error, "GitHubNetworkError")
        ? Option.match(tokenFailure(error), {
            onNone: () => true,
            onSome: (token) =>
              Predicate.isTagged(token.cause, "GitHubUnavailable") &&
              !notGranted(token),
          })
        : false,
  });

interface Held {
  readonly token: string;
  readonly until: number;
}

export class GitHubAccess extends Context.Service<
  GitHubAccess,
  {
    readonly client: (input: {
      readonly repo: RepoSlug;
      readonly use: Use;
    }) => Effect.Effect<GitHubInterface>;
    /** Always the machine's own login. */
    readonly asUser: () => Effect.Effect<GitHubInterface>;
    /**
     * The token git uses for `repo`: the App's, else the machine's login,
     * else none when neither can be read, so git falls back to the machine's
     * own credentials. With `asUser`, the machine's login or none.
     */
    readonly token: (input: {
      readonly repo: RepoSlug;
      readonly use: Use;
      readonly asUser?: boolean;
    }) => Effect.Effect<Option.Option<Redacted.Redacted>>;
  }
>()("@upkeep/worker/runtime/GitHub/GitHubAccess") {}

export const layer = Layer.effect(
  GitHubAccess,
  Effect.gen(function* () {
    const github = yield* GitHubService;
    const http = yield* HttpClient.HttpClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const gh = yield* Gh;

    const held = yield* Ref.make<ReadonlyMap<string, Held>>(new Map());

    const clients = yield* Ref.make<ReadonlyMap<string, GitHubInterface>>(
      new Map(),
    );

    const machineToken = Auth.Token.fromGhCli().pipe(
      Effect.provideService(Gh, gh),
      Effect.map(Redacted.value),
    );

    const reuse = (key: string, read: Effect.Effect<Held, unknown>) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = (yield* Ref.get(held)).get(key);

        if (cached !== undefined && now < cached.until) return cached.token;

        const fresh = yield* read;

        yield* Ref.update(held, (all) => new Map(all).set(key, fresh));

        return fresh.token;
      });

    const readMachine = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const token = yield* machineToken;

      return { token, until: now + machineFor };
    });

    const tokenFor = (repo: RepoSlug, use: Use) =>
      reuse(
        `${repo}:${use}`,
        github.token({ repo, use }).pipe(
          Effect.map(({ token, expiresAt }): Held => ({
            token: Redacted.value(token),
            until: DateTime.toEpochMillis(expiresAt) - refreshBefore,
          })),
          Effect.catchTag("NoInstallation", () => readMachine),
        ),
      );

    const signed = (token: Effect.Effect<string, unknown>) =>
      HttpClient.mapRequestEffect(http, (request) =>
        token.pipe(
          Effect.map((value) => HttpClientRequest.bearerToken(request, value)),
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: new TokenUnavailable({ cause }),
                  description: "Couldn't get a GitHub token",
                }),
              }),
          ),
        ),
      );

    const make = (token: Effect.Effect<string, unknown>) =>
      GitHub.pipe(
        Effect.provide(
          layerHttpClient({
            token: Redacted.make("per-request"),
            timeout: requestTimeout,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(HttpClient.HttpClient, signed(token)),
                Layer.succeed(FileSystem.FileSystem, fileSystem),
              ),
            ),
          ),
        ),
      );

    const cached = (key: string, token: Effect.Effect<string, unknown>) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(clients)).get(key);

        if (existing !== undefined) return existing;

        const created = yield* make(token);

        yield* Ref.update(clients, (all) => new Map(all).set(key, created));

        return created;
      });

    return GitHubAccess.of({
      client: ({ repo, use }) => cached(`${repo}:${use}`, tokenFor(repo, use)),
      asUser: () => cached("user", reuse("user", readMachine)),
      token: ({ repo, use, asUser }) =>
        (asUser === true
          ? reuse("user", readMachine)
          : tokenFor(repo, use)
        ).pipe(
          Effect.map((token) => Redacted.make(token)),
          // Such as a permission the App's installation isn't granted: git then has no token
          Effect.tapError((error) =>
            Predicate.isTagged(error, "GitHubUnavailable") &&
            Predicate.hasProperty(error, "message")
              ? Effect.logWarning(
                  `No GitHub ${use} token for ${repo}: ${String(error.message)}`,
                )
              : Effect.void,
          ),
          Effect.option,
        ),
    });
  }),
);

/** W4's `GitAuth` from the tokens above, so git pushes and fetches with the App's token. */
export const layerGitAuth = Layer.effect(
  GitAuth,
  Effect.gen(function* () {
    const access = yield* GitHubAccess;
    const github = yield* GitHubService;

    // The App's name doesn't change, so it's asked for until it's answered once
    const bot = yield* Ref.make(Option.none<string>());

    const coAuthor = () =>
      Effect.gen(function* () {
        const known = yield* Ref.get(bot);

        if (Option.isSome(known)) return known;

        const read = yield* github.coAuthor().pipe(
          Effect.map(Option.some),
          // An older server has no answer for it at all, so defects count too
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Couldn't read the GitHub App's name",
              cause,
            ).pipe(Effect.as(Option.none<string>())),
          ),
        );

        yield* Ref.set(bot, read);

        return read;
      });

    return GitAuth.of({ token: (input) => access.token(input), coAuthor });
  }),
);

/** `gh`, for the machine's login: the one place the runtime builds it, over the spawner. */
export const layerGh = ghLayer();

export type GhRequirements = ChildProcessSpawner.ChildProcessSpawner;
