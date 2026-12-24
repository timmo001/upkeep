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
import { CheckoutPack, MoveId } from "@upkeep/api/moves/Schema";
import {
  bearer,
  movePackPath,
  sessionSnapshotPath,
  snapshotLeftHeader,
} from "@upkeep/api/protocol";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Effect, Fiber, Layer, Option, Redacted, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { SqlClient } from "effect/sql";
import { Relocation } from "../sessions/Relocation.ts";
import { route } from "./Http.ts";
import { Packs } from "./Packs.ts";
import { Snapshots } from "./Snapshots.ts";
import { Fixture, layer } from "./testing.ts";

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

test("an upload that finishes after its session moved or ended keeps nothing", async () => {
  const outcome = await Effect.runPromise(
    serve((fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* Sessions.Service;
        const snapshots = yield* Snapshots;
        const relocation = yield* Relocation;
        const fixture = yield* Fixture;

        yield* fixture.connect("alpha", { tools: ["opencode"] });
        yield* fixture.connect("beta", { tools: ["opencode"] });

        const token = (machine: MachineId) =>
          infra
            .issueToken({ name: machine, scope: "worker", machine })
            .pipe(Effect.map((issued) => Redacted.value(issued.secret)));

        const onAlpha = yield* token(alpha);
        const onBeta = yield* token(beta);

        const start = sessions.start({
          title: "Session",
          role: "builder",
          why: "To be copied",
          prompt: "go",
          machine: alpha,
        });

        const moving = yield* start;
        const ending = yield* start;

        const copyOf = (session: string, directory: string) =>
          JSON.stringify({
            sessions: [
              {
                id: session,
                parent: null,
                title: "Session",
                directory,
                running: false,
                transcript: { info: {}, messages: [] },
              },
            ],
            folders: [CheckoutPack.cases.Plain.make({ directory })],
          });

        const put = (session: string, bearing: string, body: BodyInit) =>
          fetch(
            new Request(`http://upkeep${sessionSnapshotPath(session)}`, {
              method: "PUT",
              headers: { authorization: bearer(bearing) },
              body,
            }),
          ).pipe(Effect.map((response) => response.status));

        // Holds its body back until `during` is done, once the server reads it
        const slow = <A, E, R>(
          session: string,
          body: string,
          during: Effect.Effect<A, E, R>,
        ) =>
          Effect.gen(function* () {
            const reading = Promise.withResolvers<void>();
            const finish = Promise.withResolvers<void>();

            const held = new ReadableStream<Uint8Array>(
              {
                pull: async (controller) => {
                  reading.resolve();
                  await finish.promise;
                  controller.enqueue(new TextEncoder().encode(body));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            );

            const sending = yield* Effect.forkChild(
              put(session, onAlpha, held),
            );

            yield* Effect.promise(() => reading.promise);
            yield* during;
            finish.resolve();

            return yield* Fiber.join(sending);
          });

        const newer = copyOf(moving.id, "/newer");

        const moved = yield* slow(
          moving.id,
          copyOf(moving.id, "/older"),
          relocation
            .relocate({
              session: moving.id,
              machine: beta,
              runner: moving.runner,
              directory: moving.directory,
            })
            .pipe(Effect.andThen(put(moving.id, onBeta, newer))),
        );

        const ended = yield* slow(
          ending.id,
          copyOf(ending.id, "/ended"),
          sessions.observe({ session: ending.id, state: "ended" }),
        );

        yield* snapshots.copyToMove(moving.id, beta, MoveId.make("mv_moved"));

        const kept = yield* (yield* Packs).read("mv_moved");

        return {
          statuses: [moved, ended],
          newer:
            Option.isSome(kept) &&
            (yield* Stream.mkString(Stream.decodeText(kept.value))) === newer,
          rows: yield* sql<{
            readonly session: string;
          }>`SELECT session FROM session_snapshots`.pipe(
            Effect.map((rows) => rows.map((row) => row.session)),
          ),
          moving: moving.id,
        };
      }),
    ),
  );

  expect(outcome.statuses).toEqual([404, 404]);
  expect(outcome.newer).toBe(true);
  expect(outcome.rows).toEqual([outcome.moving]);
});

test("a session's copy is taken gzipped from the machine it's on alone, and only for a worker of its own", async () => {
  const outcome = await Effect.runPromise(
    serve((fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* Sessions.Service;
        const snapshots = yield* Snapshots;
        const fixture = yield* Fixture;

        yield* fixture.connect("alpha", { tools: ["opencode"] });

        const token = (name: string, machine: MachineId) =>
          infra
            .issueToken({ name, scope: "worker", machine })
            .pipe(Effect.map((issued) => Redacted.value(issued.secret)));

        const onAlpha = yield* token("a", alpha);
        const onBeta = yield* token("b", beta);

        const start = (role: "builder" | "coordinator") =>
          sessions.start({
            title: "Session",
            role,
            why: "To be copied",
            prompt: "go",
            machine: alpha,
          });

        const worker = yield* start("builder");
        const coordinator = yield* start("coordinator");
        const forRun = yield* start("builder");

        yield* sql`UPDATE sessions SET owner = json_set(owner, '$.run', 'run_one'),
          owner_run = 'run_one' WHERE id = ${forRun.id}`.pipe(Effect.orDie);

        const copy = JSON.stringify({
          sessions: [
            {
              id: worker.id,
              parent: null,
              title: "Session",
              directory: "/tmp",
              running: false,
              transcript: { info: {}, messages: [] },
            },
          ],
          folders: [CheckoutPack.cases.Plain.make({ directory: "/tmp" })],
        });

        const put = (session: string, bearing: string, body: string) =>
          fetch(
            new Request(`http://upkeep${sessionSnapshotPath(session)}`, {
              method: "PUT",
              headers: {
                authorization: bearer(bearing),
                "content-encoding": "gzip",
              },
              body: Bun.gzipSync(body),
            }),
          ).pipe(Effect.map((response) => response.status));

        const statuses = [
          yield* put(worker.id, "nonsense", copy),
          yield* put(worker.id, onBeta, copy),
          yield* put(coordinator.id, onAlpha, copy),
          yield* put(forRun.id, onAlpha, copy),
          yield* put("ses_unknown", onAlpha, copy),
          yield* put(worker.id, onAlpha, "not a copy"),
          yield* put(worker.id, onAlpha, copy),
        ];

        // Another session's copy sent for this one replaces nothing
        const wrong = yield* put(
          worker.id,
          onAlpha,
          copy.replaceAll(worker.id, "ses_other"),
        );

        yield* snapshots.copyToMove(worker.id, alpha, MoveId.make("mv_copy"));

        const kept = yield* (yield* Packs).read("mv_copy");

        const stored = Option.isNone(kept)
          ? ""
          : yield* Stream.mkString(Stream.decodeText(kept.value));

        const skipped = yield* put(
          worker.id,
          onAlpha,
          JSON.stringify({ skipped: "too big" }),
        );

        // With what it left in a header, the pack is kept as it arrives, undecoded
        const streamed = (body: Uint8Array<ArrayBuffer>, left: string) =>
          fetch(
            new Request(`http://upkeep${sessionSnapshotPath(worker.id)}`, {
              method: "PUT",
              headers: {
                authorization: bearer(onAlpha),
                "content-encoding": "gzip",
                [snapshotLeftHeader]: left,
              },
              body,
            }),
          ).pipe(Effect.map((response) => response.status));

        const left = encodeURIComponent(JSON.stringify([".env"]));
        const newer = copy.replace("/tmp", "/newer");
        const gzipped = Bun.gzipSync(newer);

        const headed = [
          yield* streamed(gzipped, left),
          yield* streamed(gzipped.slice(0, -20), left),
          yield* streamed(Bun.gzipSync(""), left),
          yield* streamed(new TextEncoder().encode("not gzipped"), left),
          yield* streamed(gzipped, "not a list"),
        ];

        yield* snapshots.copyToMove(worker.id, alpha, MoveId.make("mv_newer"));

        const whole = yield* (yield* Packs).read("mv_newer");

        return {
          statuses,
          wrong,
          same: stored === copy,
          skipped,
          headed,
          newer:
            Option.isSome(whole) &&
            (yield* Stream.mkString(Stream.decodeText(whole.value))) === newer,
          left: (yield* sql<{
            readonly left: string;
          }>`SELECT "left" FROM session_snapshots WHERE session = ${worker.id}`)[0]
            ?.left,
          session: (yield* sessions.get({ session: worker.id })).snapshot,
          bytes: newer.length,
        };
      }),
    ),
  );

  expect(outcome.statuses).toEqual([401, 404, 404, 404, 404, 400, 200]);
  expect(outcome.wrong).toBe(400);
  expect(outcome.same).toBe(true);
  expect(outcome.skipped).toBe(200);
  expect(outcome.headed).toEqual([200, 400, 400, 400, 400]);
  expect(outcome.newer).toBe(true);
  expect(outcome.left).toBe('[".env"]');
  expect(outcome.session).toMatchObject({ bytes: outcome.bytes });
});
