/**
 * What plain routes share: who they answer, with which status, and a stream
 * ending once its token is gone.
 */
import { expect, test } from "bun:test";
import * as Infra from "@upkeep/api/infra/Service";
import { Duration, Effect, Fiber, Redacted, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { layerMemory } from "../settings/testing.ts";
import { answerFor, whileTokenKept } from "./plain.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Infra.Service>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layerMemory), Effect.provide(TestClock.layer())),
  );

const requestWith = (secret: string | undefined) =>
  Effect.provideService(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(
      new Request("http://upkeep/api/thing", {
        ...(secret !== undefined && {
          headers: { authorization: `Bearer ${secret}` },
        }),
      }),
    ),
  );

test("a plain route answers its own kinds, 403 to another and 401 to none", async () => {
  const statuses = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const issue = (scope: "home-assistant" | "dashboard") =>
        infra
          .issueToken({ name: scope, scope })
          .pipe(Effect.map((issued) => Redacted.value(issued.secret)));

      const secrets = [
        yield* issue("home-assistant"),
        yield* issue("dashboard"),
        "upk_nothing",
        undefined,
      ];

      return yield* Effect.forEach(secrets, (secret) =>
        answerFor(["home-assistant"], () =>
          Effect.succeed(HttpServerResponse.empty()),
        ).pipe(
          requestWith(secret),
          Effect.map((response) => response.status),
        ),
      );
    }),
  );

  expect(statuses).toEqual([204, 403, 401, 401]);
});

test("a stream ends at the next keep-alive once its token is revoked", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const issued = yield* infra.issueToken({
        name: "Home Assistant",
        scope: "home-assistant",
      });

      const stream = yield* whileTokenKept(
        { token: issued.token.id, scope: "home-assistant" },
        Stream.never,
      ).pipe(requestWith(Redacted.value(issued.secret)));

      const reading = yield* Effect.forkChild(Stream.runDrain(stream));

      yield* TestClock.adjust(Duration.seconds(60));
      const whileKept = reading.pollUnsafe();

      yield* infra.revokeToken({ id: issued.token.id });
      yield* TestClock.adjust(Duration.seconds(25));
      yield* Fiber.join(reading);

      return { whileKept };
    }),
  );

  expect(outcome.whileKept).toBeUndefined();
});
