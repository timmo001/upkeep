/**
 * `upkeep pair` when it can't pair: an address that isn't a URL, a server
 * that can't be reached, and an answer that isn't a token are each a
 * `PairingRefused` the command prints, never a throw or an unhandled defect.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, Exit, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { PairingRefused, pair } from "./pair.ts";

const attempt = (server: string, http: Layer.Layer<HttpClient.HttpClient>) =>
  Effect.runPromise(
    pair({ server, code: "abc", name: "laptop" }).pipe(
      Effect.provide(http),
      Effect.provide(BunServices.layer),
      Effect.exit,
    ),
  );

const refusal = (exit: Exit.Exit<unknown, PairingRefused>) =>
  Exit.isFailure(exit)
    ? Option.getOrUndefined(Exit.findErrorOption(exit))
    : undefined;

const answering = (body: string, status = 200) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(body, { status })),
      ),
    ),
  );

test("an address that isn't a URL is refused, not thrown", async () => {
  const failure = refusal(await attempt("not a url", FetchHttpClient.layer));

  expect(failure).toBeInstanceOf(PairingRefused);
  expect(failure?.status).toBe(0);
  expect(failure?.message).toContain("not a url");
});

test("a server that can't be reached is refused with why", async () => {
  const failure = refusal(
    await attempt("http://127.0.0.1:1", FetchHttpClient.layer),
  );

  expect(failure).toBeInstanceOf(PairingRefused);
  expect(failure?.status).toBe(0);
  expect(failure?.message).toContain("Couldn't pair with http://127.0.0.1:1");
});

test("a 200 that isn't a token is refused, not a defect", async () => {
  const failure = refusal(
    await attempt("https://upkeep.example", answering('{"nope":true}')),
  );

  expect(failure).toBeInstanceOf(PairingRefused);
  expect(failure?.message).toContain("Couldn't pair with");
});

test("the server's own refusal keeps its status and its reason", async () => {
  const failure = refusal(
    await attempt(
      "https://upkeep.example",
      answering('{"error":"That code has expired"}', 400),
    ),
  );

  expect(failure?.status).toBe(400);
  expect(failure?.message).toBe("That code has expired");
});
