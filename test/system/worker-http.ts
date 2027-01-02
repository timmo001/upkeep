/**
 * How the suites' worker processes fetch: GitHub's API is answered by the
 * suite's stand-in, and refused when there is none, so no worker reaches the
 * real GitHub.
 */
import { Effect, Layer } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";

const githubApi = /^https:\/\/api\.github\.com(?=\/|$)/;

const refused = (request: HttpClientRequest.HttpClientRequest) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description:
        "refused: this suite gave its worker no GitHub stand-in, and no suite may reach the real GitHub",
    }),
  });

/** Fetch, with the GitHub stand-in at `github`, or none. */
export const workerHttp = (github = "") =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.mapRequestEffect(client, (request) => {
        if (!githubApi.test(request.url)) return Effect.succeed(request);

        if (github === "") return Effect.fail(refused(request));

        return Effect.succeed(
          HttpClientRequest.setUrl(
            request,
            request.url.replace(githubApi, github),
          ),
        );
      }),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
