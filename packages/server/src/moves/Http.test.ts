/**
 * A move's pack over `PUT` and `GET /api/moves/<move>/pack`, over Moves'
 * real `layerSql` and the real Infra: the old machine's worker token writes it
 * while the move is packing, the new machine's reads it while it lands, and
 * nobody else can; a move that isn't going on, or a name that isn't a move, is
 * a 404. A 50 MiB pack, bigger than a message on the channel carries, travels
 * whole.
 */
import { expect, test } from "bun:test";
import { MachineId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { bearer, movePackPath } from "@upkeep/api/protocol";
import { Effect, Layer, Redacted } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { SqlClient } from "effect/sql";
import { route } from "./Http.ts";
import { Packs } from "./Packs.ts";
import { layer } from "./testing.ts";

const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");

const request = (
  method: "GET" | "PUT",
  move: string,
  token?: string,
  body?: Uint8Array<ArrayBuffer>,
) =>
  new Request(`http://upkeep${movePackPath(move)}`, {
    method,
    headers: token === undefined ? {} : { authorization: bearer(token) },
    ...(body !== undefined && { body }),
  });

const serve = <A, E>(
  use: (
    fetch: (request: Request) => Effect.Effect<Response>,
  ) => Effect.Effect<A, E, Layer.Success<typeof layer>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;

      const context = yield* Layer.buildWithMemoMap(
        layer,
        memoMap,
        yield* Effect.scope,
      );

      const app = HttpRouter.toWebHandler(
        route.pipe(
          Layer.provide(HttpServer.layerServices),
          Layer.provideMerge(layer),
        ),
        { memoMap, disableLogger: true },
      );

      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));

      return yield* use((req) => Effect.promise(() => app.handler(req))).pipe(
        Effect.provide(context),
      );
    }),
  );

test("a pack is written by the old machine's worker and read by the new one's, whole, and by no one else", async () => {
  const pack = new Uint8Array(50 * 1024 * 1024);

  for (let at = 0; at < pack.length; at += 65536)
    crypto.getRandomValues(pack.subarray(at, at + 65536));

  const outcome = await Effect.runPromise(
    serve((fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;
        const sql = yield* SqlClient.SqlClient;
        const packs = yield* Packs;

        const token = (name: string, machine?: MachineId) =>
          infra
            .issueToken(
              machine === undefined
                ? { name, scope: "plugin" }
                : { name, scope: "worker", machine },
            )
            .pipe(Effect.map((issued) => Redacted.value(issued.secret)));

        const onAlpha = yield* token("a", alpha);
        const onBeta = yield* token("b", beta);
        const plugin = yield* token("p");

        const open = (state: string) =>
          sql`INSERT OR REPLACE INTO session_moves
            (id, session, title, from_machine, to_machine, state, sessions, members, message, progress, created_at, updated_at)
            VALUES ('mv_http', 'ses_one', 'One', 'alpha', 'beta', ${state}, '[]', '[]', NULL, '{}', 0, 0)`.pipe(
            Effect.orDie,
          );

        yield* open("moving");

        const status = (response: Response) => response.status;

        const unauthenticated = yield* fetch(
          request("PUT", "mv_http", undefined, pack),
        );

        const notAWorker = yield* fetch(
          request("PUT", "mv_http", plugin, pack),
        );

        const wrongSide = yield* fetch(request("PUT", "mv_http", onBeta, pack));

        const nonsense = yield* fetch(request("PUT", "..", onAlpha, pack));

        const written = yield* fetch(request("PUT", "mv_http", onAlpha, pack));

        const readByOld = yield* fetch(request("GET", "mv_http", onAlpha));
        const readByNew = yield* fetch(request("GET", "mv_http", onBeta));

        const back = new Uint8Array(
          yield* Effect.promise(() => readByNew.arrayBuffer()),
        );

        const kept = yield* packs.read("mv_http");

        yield* open("done");

        const afterwards = yield* fetch(request("GET", "mv_http", onBeta));

        const rewritten = yield* fetch(
          request("PUT", "mv_http", onAlpha, pack),
        );

        return {
          statuses: [
            unauthenticated,
            notAWorker,
            wrongSide,
            nonsense,
            written,
            readByOld,
            readByNew,
            afterwards,
            rewritten,
          ].map(status),
          same:
            back.length === pack.length &&
            back.every((byte, at) => byte === pack[at]),
          kept: kept._tag,
          written: yield* Effect.promise(() => written.json()),
        };
      }),
    ),
  );

  expect(outcome.statuses).toEqual([
    401, 401, 404, 404, 200, 404, 200, 404, 404,
  ]);
  expect(outcome.written).toEqual({ bytes: pack.length });
  expect(outcome.same).toBe(true);
  expect(outcome.kept).toBe("Some");
});
