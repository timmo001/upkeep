/**
 * `GET /api/repositories` answers the repositories `dot` lists to a dashboard
 * or CLI token; no token is a 401 and another scope a 401. The name is
 * invented.
 */
import { expect, test } from "bun:test";
import * as Infra from "@upkeep/api/infra/Service";
import { bearer } from "@upkeep/api/protocol";
import { repositoriesPath } from "@upkeep/api/repositories";
import { Effect, Redacted, Ref } from "effect";
import { type Output, serve } from "./testing.ts";

const get = (token?: string) =>
  new Request(`http://upkeep${repositoriesPath}`, {
    headers: token === undefined ? {} : { authorization: bearer(token) },
  });

test("the repositories come to dashboard and CLI tokens only", async () => {
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const output = yield* Ref.make<Output>({
        stdout: JSON.stringify([
          { name: "[XX] Thing", path: "/work/thing", github: "acme/thing" },
        ]),
        code: 0,
      });

      const asked = yield* Ref.make(0);

      return yield* serve(output, asked, (fetch) =>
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

          const listed = yield* fetch(get(Redacted.value(dashboard.secret)));

          return {
            body: yield* Effect.promise(() => listed.json()),
            statuses: [
              listed.status,
              (yield* fetch(get())).status,
              (yield* fetch(get(Redacted.value(plugin.secret)))).status,
            ],
          };
        }),
      );
    }),
  );

  expect(outcome).toEqual({
    body: [
      {
        name: "[XX] Thing",
        path: "/work/thing",
        slug: "acme/thing",
        aliases: [],
      },
    ],
    statuses: [200, 401, 401],
  });
});
