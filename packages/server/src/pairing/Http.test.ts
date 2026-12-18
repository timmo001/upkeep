/**
 * Pairing over HTTP: starting one needs a dashboard token, completing one
 * needs none and answers the new token's secret once, and a code used or
 * unknown is a 410.
 */
import { expect, test } from "bun:test";
import * as Infra from "@upkeep/api/infra/Service";
import { bearer, pairingPaths } from "@upkeep/api/protocol";
import { Effect, Redacted } from "effect";
import { layerMemory, serve } from "../settings/testing.ts";
import { routes } from "./Http.ts";

const post = (
  path: string,
  body: Readonly<Record<string, string>>,
  token: string | undefined,
) => {
  const headers = new Headers({ "content-type": "application/json" });

  if (token !== undefined) headers.set("authorization", bearer(token));

  return new Request(`http://upkeep${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
};

test("a dashboard token starts a pairing and a new device completes it with no token", async () => {
  const outcome = await Effect.runPromise(
    serve(routes, layerMemory([]), (fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;

        const dashboard = yield* infra.issueToken({
          name: "dash",
          scope: "dashboard",
        });

        const plugin = yield* infra.issueToken({
          name: "plug",
          scope: "plugin",
        });

        const start = (token: string | undefined) =>
          fetch(post(pairingPaths.start, { scope: "cli" }, token));

        const noToken = yield* start(undefined);
        const wrongScope = yield* start(Redacted.value(plugin.secret));
        const started = yield* start(Redacted.value(dashboard.secret));
        const pairing = yield* Effect.promise(() => started.json());

        const badBody = yield* fetch(
          post(
            pairingPaths.start,
            { scope: "nothing" },
            Redacted.value(dashboard.secret),
          ),
        );

        const complete = yield* fetch(
          post(
            pairingPaths.complete,
            { code: pairing.code, name: "terminal" },
            undefined,
          ),
        );

        const issued = yield* Effect.promise(() => complete.json());

        const reused = yield* fetch(
          post(
            pairingPaths.complete,
            { code: pairing.code, name: "terminal" },
            undefined,
          ),
        );

        const caller = yield* infra.verify({
          secret: Redacted.make(issued.secret),
        });

        return {
          statuses: [
            noToken.status,
            wrongScope.status,
            started.status,
            badBody.status,
            complete.status,
            reused.status,
          ],
          pairing,
          issued,
          caller,
        };
      }),
    ),
  );

  expect(outcome.statuses).toEqual([401, 401, 200, 400, 200, 410]);
  expect(outcome.pairing).toMatchObject({ scope: "cli" });
  expect(outcome.issued.token).toMatchObject({
    name: "terminal",
    scope: "cli",
  });
  expect(outcome.issued.secret).toStartWith("upk_");
  expect(outcome.caller).toMatchObject({ scope: "cli" });
});
