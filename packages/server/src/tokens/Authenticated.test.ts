/**
 * The default deny for light tokens, over every tag in `ServerRpcs`, so a new
 * RPC is covered as it's added. Each tag is called through the real
 * middleware with a real light token, on a stand-in group that takes no
 * payload, since a payload is decoded before the middleware is asked.
 */
import { expect, test } from "bun:test";
import { Authenticated } from "@upkeep/api/auth";
import * as Infra from "@upkeep/api/infra/Service";
import { authHeader, bearer } from "@upkeep/api/protocol";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Redacted } from "effect";
import { Rpc, RpcGroup, RpcTest } from "effect/rpc";
import { layerMemory } from "../settings/testing.ts";
import * as Authenticate from "./Authenticated.ts";

const tags = [...ServerRpcs.requests.keys()];

const standIn = RpcGroup.make(...tags.map((tag) => Rpc.make(tag))).middleware(
  Authenticated,
);

const handlers = standIn.toLayer(
  Object.fromEntries(tags.map((tag) => [tag, () => Effect.void])),
);

/** The tags a new token of this scope gets past the middleware with. */
const openTo = (scope: "light" | "home-assistant") =>
  Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const { secret } = yield* infra.issueToken({ name: "Sam", scope });

      const client = yield* RpcTest.makeClient(standIn, { flatten: true });
      const headers = { [authHeader]: bearer(Redacted.value(secret)) };

      const answered = yield* Effect.forEach(tags, (tag) =>
        client(tag, undefined, { headers }).pipe(
          Effect.as([tag]),
          Effect.catchTag("Unauthorized", () => Effect.succeed([])),
        ),
      );

      return answered.flat();
    }).pipe(
      Effect.scoped,
      Effect.provide(handlers),
      Effect.provide(Authenticate.layer),
      Effect.provide(layerMemory),
    ),
  );

test("a home-assistant token is refused every RPC", async () => {
  expect(await openTo("home-assistant")).toEqual([]);
});

test("a light token is refused every RPC but its own page's", async () => {
  const open = await openTo("light");

  expect(open.toSorted()).toEqual([...Authenticate.lightCalls].toSorted());

  // And no RPC is served without the middleware that refuses it
  expect(
    [...ServerRpcs.requests.values()].flatMap((rpc) =>
      rpc.middlewares.has(Authenticated) ? [] : [rpc._tag],
    ),
  ).toEqual([]);
});
