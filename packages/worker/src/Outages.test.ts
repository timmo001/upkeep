/**
 * Which failures count as GitHub not answering. Only GitHub's own silence
 * holds a run for an outage: a request the worker couldn't send, such as when
 * `gh` fails and gives no token, fails the run straight away, freeing its
 * slot, rather than waiting hours for a GitHub that was never down.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  GitHub,
  GitHubHttpError,
  GitHubNetworkError,
  GitHubTimeoutError,
  type GitHubError,
} from "@timmo001/effect-gh";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { gitHubWith, TokenUnavailable } from "./GitHubApp";
import { probe, unanswered } from "./Outages";

const request = HttpClientRequest.get("https://api.github.com/repos/cli/cli");

const transport = (cause: unknown) =>
  new GitHubNetworkError({
    cause: new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause,
        description: "failed",
      }),
    }),
  });

const http = (status: number, message: string) =>
  new GitHubHttpError({
    status,
    method: "GET",
    url: request.url,
    message,
    documentationUrl: null,
    retryAfter: null,
    rateLimit: null,
  });

/** A failure, and whether it means GitHub didn't answer. */
const failure = gen.oneOf<readonly [GitHubError, boolean]>([
  gen.constant([new GitHubTimeoutError({ timeoutMs: 30_000 }), true] as const),
  gen
    .constantFrom("ECONNREFUSED", "getaddrinfo ENOTFOUND api.github.com")
    .map((why) => [transport(new Error(why)), true] as const),
  gen
    .constantFrom(
      "error: unexpected argument '--frozen-lockfile' found",
      "mise ERROR no tasks defined in /tmp",
      "",
    )
    .map(
      (why) =>
        [
          transport(new TokenUnavailable({ cause: new Error(why) })),
          false,
        ] as const,
    ),
  gen
    .constantFrom(408, 500, 502, 503, 504)
    .map((status) => [http(status, "Server Error"), true] as const),
  gen
    .constantFrom(401, 404, 422)
    .map((status) => [http(status, "Not Found"), false] as const),
  gen.constant([http(403, "API rate limit exceeded"), false] as const),
]);

propTest(
  "only GitHub's own silence counts as it not answering, never a missing token",
  property(failure, ([error, silent], cx) => {
    cx.collect(error._tag);

    expect(unanswered(error)).toBe(silent);
  }),
);

/** Whether `probe("rest")` finds GitHub up, through the worker's own client. */
const restUp = (
  token: Effect.Effect<string, unknown>,
  client: HttpClient.HttpClient,
) =>
  Effect.runPromise(
    gitHubWith(token).pipe(
      Effect.flatMap((github) =>
        probe("rest").pipe(Effect.provideService(GitHub, github)),
      ),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, client),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("git isn't run")),
          ),
          FileSystem.layerNoop({}),
        ),
      ),
    ),
  );

const answering = HttpClient.make((sent) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(sent, new Response("{}", { status: 200 })),
  ),
);

const refused = HttpClient.make((sent) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: sent,
        description: "connect ECONNREFUSED",
      }),
    }),
  ),
);

test("a token the worker can't read leaves GitHub up, so the run fails on its own error", async () => {
  // As on a worker whose `gh` is a broken mise shim
  const broken = Effect.fail(new Error("mise ERROR no tasks defined in /tmp"));

  expect(await restUp(broken, refused)).toBe(true);
  expect(await restUp(Effect.succeed("token"), answering)).toBe(true);
  expect(await restUp(Effect.succeed("token"), refused)).toBe(false);
});
