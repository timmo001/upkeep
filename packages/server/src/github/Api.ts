/**
 * The one way the server reaches GitHub's REST API: `@timmo001/effect-gh`'s
 * client over whichever `HttpClient` is provided (`fetch` in the server, a
 * recorded reply in tests), built for one token, and the mapping of its
 * failures to `GitHubUnavailable`, with `retryAfter` when GitHub's headers
 * give one.
 */
import { GitHub, type GitHubError, layerHttpClient } from "@timmo001/effect-gh";
import { GitHubUnavailable } from "@upkeep/api/github/Schema";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  type Redacted,
} from "effect";
import { HttpClient } from "effect/http";

const userAgent = "upkeep";

/** A client for GitHub as one token: the App's JWT, an installation token or his own. */
export const clientFactory = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const files = yield* FileSystem.FileSystem;

  return (token: Redacted.Redacted) =>
    GitHub.pipe(
      Effect.provide(
        layerHttpClient({ token, userAgent }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, files)),
        ),
      ),
    );
});

export type ClientFactory = Effect.Success<typeof clientFactory>;

/** GitHub failed or refused: `GitHubUnavailable`, with when to retry if its headers said. */
export const unavailable = (error: GitHubError) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    if (Predicate.isTagged(error, "GitHubHttpError")) {
      const waitMillis =
        error.retryAfter !== null
          ? error.retryAfter * 1000
          : error.rateLimit !== null && error.rateLimit.remaining === 0
            ? error.rateLimit.reset * 1000 - now
            : undefined;

      const message = `GitHub answered ${error.status}: ${error.message}`;

      return yield* waitMillis === undefined
        ? new GitHubUnavailable({ message })
        : new GitHubUnavailable({
            message,
            retryAfter: DateTime.makeUnsafe(now + Math.max(0, waitMillis)),
          });
    }

    return yield* new GitHubUnavailable({
      message: `GitHub failed: ${error._tag}`,
    });
  });
