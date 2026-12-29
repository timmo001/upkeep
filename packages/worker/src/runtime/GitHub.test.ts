/**
 * The worker's GitHub tokens against a test clock: an App token is kept until
 * five minutes before it expires, then fetched again; a repository the App
 * isn't installed on falls back to the machine's `gh` login, read again every
 * five minutes; and a GitHub failure is transient only when the request
 * failed in transit or the server's token service was unavailable, never when
 * a token couldn't be had for another reason.
 */
import { BunServices } from "@effect/platform-bun";
import { GitHubNetworkError } from "@timmo001/effect-gh";
import { Gh } from "@timmo001/effect-gh/cli";
import { RepoSlug } from "@upkeep/api/ids";
import {
  GitHubUnavailable,
  NoInstallation,
  notGrantedPhrase,
  type Token,
} from "@upkeep/api/github/Schema";
import { Service as GitHubService } from "@upkeep/api/github/Service";
import { expect, test } from "bun:test";
import {
  Clock,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { at } from "./fixtures.ts";
import {
  GitHubAccess,
  githubFailure,
  layer,
  TokenUnavailable,
} from "./GitHub.ts";
import { clockFrom } from "./testing.ts";

const start = Date.parse("2026-03-10T12:00:00Z");

const repo = Schema.decodeUnknownSync(RepoSlug)("timmo001/upkeep");

const minute = 60_000;

type Mode = "app" | "none" | "down";

const unused = () => Effect.die("unused");

/** The server's `github.token`, answering as `mode` says and counting its calls. */
const service = (mode: Ref.Ref<Mode>, calls: Ref.Ref<number>) =>
  Layer.succeed(
    GitHubService,
    GitHubService.of({
      ingest: unused,
      events: unused,
      token: () =>
        Effect.gen(function* () {
          const n = yield* Ref.updateAndGet(calls, (count) => count + 1);
          const now = yield* Clock.currentTimeMillis;

          switch (yield* Ref.get(mode)) {
            case "none":
              return yield* new NoInstallation({ repo });

            case "down":
              return yield* new GitHubUnavailable({
                message: "GitHub is down",
              });

            case "app": {
              const token: Token = {
                token: Redacted.make(`app-${n}`),
                expiresAt: at(now + 10 * minute),
              };

              return token;
            }
          }
        }),
      attention: unused,
      refreshAttention: unused,
      attentionChanges: () => Stream.empty,
      shepherdList: unused,
      shepherdAdd: unused,
      shepherdUpdate: unused,
      shepherdStop: unused,
      shepherdRemove: unused,
      shepherdRecord: unused,
      shepherdEvents: unused,
      coAuthor: unused,
    }),
  );

/** `gh auth token`, counting how often it's run. */
const gh = (reads: Ref.Ref<number>) =>
  Layer.succeed(
    Gh,
    Gh.of({
      execute: () =>
        Ref.updateAndGet(reads, (count) => count + 1).pipe(
          Effect.map((count) => ({
            stdout: `machine-${count}\n`,
            stderr: "",
            exitCode: 0,
          })),
        ),
      json: unused,
      stream: () => Stream.die("unused"),
      interactive: unused,
    }),
  );

const noNetwork = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("The test has no network")),
);

const withAccess = async <A>(
  mode: Mode,
  body: (input: {
    readonly access: GitHubAccess["Service"];
    readonly mode: Ref.Ref<Mode>;
    readonly calls: Ref.Ref<number>;
    readonly reads: Ref.Ref<number>;
  }) => Effect.Effect<A, never, TestClock.TestClock>,
) => {
  const scope = Scope.makeUnsafe();

  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const modeRef = yield* Ref.make(mode);
        const calls = yield* Ref.make(0);
        const reads = yield* Ref.make(0);

        const context = yield* Layer.buildWithScope(
          layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                service(modeRef, calls),
                noNetwork,
                gh(reads),
                BunServices.layer,
              ),
            ),
            Layer.provideMerge(clockFrom(start)),
          ),
          scope,
        );

        return yield* Effect.provide(
          Effect.flatMap(GitHubAccess, (access) =>
            body({ access, mode: modeRef, calls, reads }),
          ),
          context,
        );
      }),
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
};

const tokenOf = (access: GitHubAccess["Service"]) =>
  access
    .token({ repo, use: "read" })
    .pipe(Effect.map(Option.map(Redacted.value)));

test("an App token is reused until five minutes before it expires", async () => {
  const seen = await withAccess("app", ({ access, calls }) =>
    Effect.gen(function* () {
      const first = yield* tokenOf(access);
      const second = yield* tokenOf(access);

      yield* TestClock.adjust(4 * minute);

      const early = yield* tokenOf(access);

      // A push to a fork asks as the user, which never mints an App token
      const own = yield* access
        .token({ repo, use: "push", asUser: true })
        .pipe(Effect.map(Option.map(Redacted.value)));

      const afterEarly = yield* Ref.get(calls);

      yield* TestClock.adjust(minute);

      return {
        first,
        second,
        early,
        own,
        afterEarly,
        refreshed: yield* tokenOf(access),
        total: yield* Ref.get(calls),
      };
    }),
  );

  expect(seen).toEqual({
    first: Option.some("app-1"),
    second: Option.some("app-1"),
    early: Option.some("app-1"),
    own: Option.some("machine-1"),
    afterEarly: 1,
    refreshed: Option.some("app-2"),
    total: 2,
  });
});

test("a repository with no installation uses the machine's gh login, read again after five minutes", async () => {
  const seen = await withAccess("none", ({ access, reads }) =>
    Effect.gen(function* () {
      const first = yield* tokenOf(access);
      const again = yield* tokenOf(access);
      const afterTwo = yield* Ref.get(reads);

      yield* TestClock.adjust(5 * minute);

      return {
        first,
        again,
        afterTwo,
        later: yield* tokenOf(access),
        total: yield* Ref.get(reads),
      };
    }),
  );

  expect(seen).toEqual({
    first: Option.some("machine-1"),
    again: Option.some("machine-1"),
    afterTwo: 1,
    later: Option.some("machine-2"),
    total: 2,
  });
});

test("tokens are kept for each use of a repository on its own", async () => {
  const seen = await withAccess("app", ({ access, calls }) =>
    Effect.gen(function* () {
      yield* access.token({ repo, use: "read" });
      yield* access.token({ repo, use: "push" });
      yield* access.token({ repo, use: "read" });

      return yield* Ref.get(calls);
    }),
  );

  expect(seen).toBe(2);
});

test("a token service that's down gives no token for git", async () => {
  const seen = await withAccess("down", ({ access }) => tokenOf(access));

  expect(seen).toEqual(Option.none());
});

const transportError = (cause: unknown) =>
  new GitHubNetworkError({
    cause: new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("https://api.github.com/user"),
        cause: new TokenUnavailable({ cause }),
        description: "Couldn't get a GitHub token",
      }),
    }),
  });

test("a GitHub outage behind a token is transient, a token that couldn't be read is not", () => {
  const outage = githubFailure(
    "ci",
    transportError(new GitHubUnavailable({ message: "GitHub is down" })),
  );

  const unreadable = githubFailure(
    "ci",
    transportError(new Error("gh auth token exited with 1")),
  );

  expect(outage.transient).toBe(true);
  expect(unreadable.transient).toBe(false);
  expect(unreadable.message).toContain("gh auth token exited with 1");
});

test("an installation not granted what a token asks for is permanent, so it isn't retried", () => {
  const refused = githubFailure(
    "ci",
    transportError(
      new GitHubUnavailable({
        message: `The GitHub App's ${notGrantedPhrase} all the permissions a ci token asks for (actions: read)`,
      }),
    ),
  );

  expect(refused.transient).toBe(false);
  expect(refused.message).toContain(notGrantedPhrase);
});

test("a request that never got an answer is transient", () => {
  const lost = githubFailure(
    "ci",
    new GitHubNetworkError({ cause: new Error("connection reset") }),
  );

  expect(lost.transient).toBe(true);
});
