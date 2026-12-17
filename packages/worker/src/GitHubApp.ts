/**
 * Runs as the GitHub App. The jobs that work across repositories on their
 * own, such as bumps and syncs, run their `gh` and `git` calls with an
 * installation token the server hands out, so bulk work counts against the
 * App's rate limit and shows as the App, and their commits credit the App's
 * bot as co-author. Heals, agents and the jobs that read what involves you
 * keep the machine's login, as do bump's code search and ci's notifications,
 * which an installation token can't read. The App's limits are its own, so
 * its jobs still start while the machine's login is down to its reserve, and
 * use the machine's login while the App's are.
 * Without an App on the server, or with a server too old to have one, every
 * job uses the machine's login.
 */
import {
  Api,
  Auth,
  GitHub,
  GitHubNetworkError,
  layerHttpClient,
  type GitHubError,
  type Interface as GitHubInterface,
} from "@timmo001/effect-gh";
import { Gh, layer as ghLayer } from "@timmo001/effect-gh/cli";
import { Catalogue, Client, type Domain } from "@upkeep/api";
import {
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  SynchronizedRef,
} from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as RateLimits from "./RateLimits";

/** The jobs that run as the App. */
const appJobs: ReadonlySet<string> = new Set(
  [
    Catalogue.bump,
    Catalogue.ci,
    Catalogue.labels,
    Catalogue.stalledUpdates,
    Catalogue.drift,
    Catalogue.sync,
    Catalogue.deps,
    Catalogue.watch,
    Catalogue.skillConsumers,
    Catalogue.skillUpdates,
    Catalogue.releases,
    Catalogue.unreleased,
  ].map(({ id }) => id),
);

/** Whether a job runs as the App, when the server has one. */
export const isAppJob = (job: string) => appJobs.has(job);

/** How long before it expires a token is replaced. */
const refreshMs = 10 * 60_000;

/** How long to wait before asking again after the server had no token. */
const retryMs = 5 * 60_000;

/**
 * The account the App is installed on, for a run that acts as the App, which
 * stands in for the signed-in user.
 */
export const Account = Context.Reference<Option.Option<string>>(
  "@upkeep/worker/GitHubApp/Account",
  { defaultValue: () => Option.none() },
);

/**
 * The App's bot, credited with `Co-authored-by` on the commits a run that
 * acts as the App makes on its own. Work that waits for you, such as a skill
 * change, runs with the machine's login and is credited to you alone.
 */
export const CoAuthor = Context.Reference<Option.Option<string>>(
  "@upkeep/worker/GitHubApp/CoAuthor",
  { defaultValue: () => Option.none() },
);

/** `git commit`'s arguments for crediting the bot, when the run has one. */
export const coAuthorTrailer = Effect.map(CoAuthor, (coAuthor) =>
  Option.match(coAuthor, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (who) => ["--trailer", `Co-authored-by: ${who}`],
  }),
);

/**
 * The machine's own GitHub client, for a run that acts as the App. None when
 * the run keeps the machine's login anyway.
 */
export const MachineGitHub = Context.Reference<Option.Option<GitHubInterface>>(
  "@upkeep/worker/GitHubApp/MachineGitHub",
  {
    defaultValue: () => Option.none(),
  },
);

/**
 * Make GitHub calls with the machine's login, even in a run that acts as the
 * App. Code search with an installation token reports every match in its count
 * but returns only some of them, differing from one call to the next, and
 * notifications belong to a user, so an installation token can't read them.
 */
export const withMachineLogin = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(MachineGitHub, (machine) =>
    Option.match(machine, {
      onNone: () => effect,
      onSome: (github) => Effect.provideService(effect, GitHub, github),
    }),
  );

/**
 * The worker couldn't read a token, such as when `gh` itself fails, so the
 * request never left the machine and says nothing about GitHub.
 */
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

/** A client that signs each request with the token current when it's sent. */
const signed = (
  client: HttpClient.HttpClient,
  token: Effect.Effect<string, unknown>,
) =>
  HttpClient.mapRequestEffect(client, (request) =>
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

/** How long a request to GitHub can take before it's cut off. */
const requestTimeout = "2 minutes";

/**
 * GitHub's API with a token read as each request is sent, so a long run
 * carries on past the hour an App token lasts.
 */
export const gitHubWith = Effect.fnUntraced(function* (
  token: Effect.Effect<string, unknown>,
) {
  const client = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;

  return yield* GitHub.pipe(
    Effect.provide(
      layerHttpClient({
        token: Redacted.make("per-request"),
        timeout: requestTimeout,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, signed(client, token)),
            Layer.succeed(FileSystem.FileSystem, fileSystem),
          ),
        ),
      ),
    ),
  );
});

/**
 * A token read once and reused for `ttl`. A failed read isn't kept, so the
 * next request reads again, rather than every request failing for the whole
 * `ttl` after `gh` failed once, as when a broken tool is fixed meanwhile.
 */
export const cachedToken = Effect.fnUntraced(function* <E>(
  read: Effect.Effect<string, E>,
  ttl: Duration.Input,
) {
  const [cached, invalidate] = yield* Effect.cachedInvalidateWithTTL(read, ttl);

  return cached.pipe(Effect.tapError(() => invalidate));
});

/**
 * GitHub as the machine's login: the token of the account `gh` is signed in
 * to, read when first needed and again every few minutes.
 */
export const machineLayer = Layer.effect(
  GitHub,
  Effect.gen(function* () {
    const gh = yield* Gh;

    const token = yield* cachedToken(
      Auth.Token.fromGhCli().pipe(
        Effect.provideService(Gh, gh),
        Effect.map(Redacted.value),
      ),
      "5 minutes",
    );

    return yield* gitHubWith(token);
  }),
);

const User = Schema.Struct({ login: Schema.String });

/**
 * Whose repositories the jobs work on: the App's account, or the signed-in
 * user, since an installation token can't read `GET /user`.
 */
export const login = Effect.gen(function* () {
  const account = yield* Account;

  if (Option.isSome(account)) return account.value;

  const { login } = yield* Api.json({ endpoint: "user", method: "GET" }, User);

  return login;
});

/**
 * What a subprocess needs to act as the App: `gh` reads the token from
 * `GH_TOKEN`, and `git` is pointed at GitHub over HTTPS, even for a clone with
 * an SSH remote, with a credential helper that hands it the same token.
 */
const environment = (token: string) => ({
  GH_TOKEN: token,
  GIT_CONFIG_COUNT: "4",
  GIT_CONFIG_KEY_0: "url.https://github.com/.insteadOf",
  GIT_CONFIG_VALUE_0: "git@github.com:",
  GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
  GIT_CONFIG_VALUE_1: "ssh://git@github.com/",
  // An empty helper clears any the machine has, so only the token is offered
  GIT_CONFIG_KEY_2: "credential.https://github.com.helper",
  GIT_CONFIG_VALUE_2: "",
  GIT_CONFIG_KEY_3: "credential.https://github.com.helper",
  GIT_CONFIG_VALUE_3:
    '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f',
});

interface Held {
  readonly token: Option.Option<Domain.GitHubToken>;
  /** When to ask the server again. */
  readonly until: number;
}

/**
 * The worker's App tokens, asked of the server as they near expiry and shared
 * by every run. `forRun` gives the services a run of a job is given: for a
 * job that runs as the App while the server has a token, a spawner and `gh`
 * that act as the App; otherwise none, so it keeps the machine's login.
 */
export const make = Effect.gen(function* () {
  const client = yield* Client;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const machine = yield* GitHub;
  const machineCli = yield* Gh;

  const machineToken = yield* cachedToken(
    Auth.Token.fromGhCli().pipe(
      Effect.provideService(Gh, machineCli),
      Effect.map(Redacted.value),
    ),
    "5 minutes",
  );

  const held = yield* SynchronizedRef.make<Held>({
    token: Option.none(),
    until: 0,
  });

  const current = SynchronizedRef.modifyEffect(held, (was) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      if (now < was.until) return [was.token, was] as const;

      const token = yield* client.work.githubToken().pipe(
        Effect.map(Option.fromNullishOr),
        Effect.catchCause((cause) =>
          Effect.logDebug(
            "Couldn't get a GitHub App token, so using the machine's login",
            cause,
          ).pipe(Effect.as(Option.none<Domain.GitHubToken>())),
        ),
      );

      const until = Option.match(token, {
        onNone: () => now + retryMs,
        onSome: ({ expiresAt }) => expiresAt - refreshMs,
      });

      return [token, { token, until }] as const;
    }),
  );

  // Each subprocess takes the token current when it starts, so a long run
  // carries on past the hour one token lasts
  const asApp = ChildProcessSpawner.make((command) =>
    current.pipe(
      Effect.flatMap((token) =>
        spawner.spawn(
          Option.match(token, {
            onNone: () => command,
            onSome: ({ token }) =>
              ChildProcess.setEnv(command, environment(token)),
          }),
        ),
      ),
    ),
  );

  const appCli = yield* Gh.pipe(
    Effect.provide(
      ghLayer().pipe(
        Layer.provide(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, asApp),
        ),
      ),
    ),
  );

  const appGitHub = yield* gitHubWith(
    current.pipe(
      Effect.flatMap((token) =>
        Option.match(token, {
          onNone: () => machineToken,
          onSome: ({ token }) => Effect.succeed(token),
        }),
      ),
    ),
  );

  // The App's own limits, read as often as the machine login's
  const appLow = yield* Effect.cachedWithTTL(
    RateLimits.low().pipe(Effect.provideService(GitHub, appGitHub)),
    "30 seconds",
  );

  /**
   * Whether a run that acts as the App can start now: the server has a token
   * and the App's limits aren't down to their reserve.
   */
  const ready = Effect.gen(function* () {
    if (Option.isNone(yield* current)) return false;

    return Option.isNone(yield* appLow);
  });

  // A job that runs as the App keeps the machine's login while the App's
  // limits are low, so it spends whichever has room
  const forRun = Effect.fnUntraced(function* (job: string) {
    if (!appJobs.has(job)) return Layer.empty;

    const token = yield* current;

    if (Option.isNone(token)) return Layer.empty;

    const low = yield* appLow;

    if (Option.isSome(low)) {
      yield* Effect.logInfo(
        `The App's ${low.value.resource === "core" ? "REST" : "GraphQL"} rate limit is down to ${low.value.remaining} of ${low.value.limit}, so ${job} uses the machine's login`,
      );

      return Layer.empty;
    }

    const spawning = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      asApp,
    );

    return Layer.mergeAll(
      spawning,
      Layer.succeed(Gh, appCli),
      Layer.succeed(GitHub, appGitHub),
      Layer.succeed(Account, Option.some(token.value.account)),
      Layer.succeed(CoAuthor, Option.fromUndefinedOr(token.value.coAuthor)),
      Layer.succeed(MachineGitHub, Option.some(machine)),
    );
  });

  return { forRun, ready };
});

/** The worker's App tokens, as {@link make} gives them. */
export type Runs = Effect.Success<typeof make>;
