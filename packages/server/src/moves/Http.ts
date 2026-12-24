/**
 * A move's pack over plain HTTP, too big for a message on a worker's channel:
 * `PUT /api/moves/<move>/pack` from the old machine's worker while the move
 * is packing, `GET` of it by the new machine's worker while the move lands.
 * Each needs a worker token of the machine the move names for it, else 401,
 * and a move that isn't going on, or isn't the machine's to read or write, is
 * a 404. A repeated `PUT` replaces the pack, as a repeated pack does. The path
 * is `movePackPath` in `@upkeep/api/protocol`.
 *
 * `PUT /api/sessions/<session>/snapshot` (`sessionSnapshotPath`) keeps a copy
 * of a session: a pack's JSON, gzipped or plain, or why none could be taken.
 * It takes a worker token of the machine the session is on, asked again once
 * the body is in, and nothing serves it back. A pack that says what it left
 * (`snapshotLeftHeader`) goes to disk as it arrives, never decoded here;
 * without it the body is decoded, as workers from before the header need. A
 * refusal says nothing of what the body held.
 */
import * as BunStream from "@effect/platform-bun/BunStream";
import { SessionId } from "@upkeep/api/ids";
import { Pack, SnapshotSkipped } from "@upkeep/api/moves/Schema";
import { Service as Moves } from "@upkeep/api/moves/Service";
import { snapshotLeftHeader } from "@upkeep/api/protocol";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Data, Effect, Layer, Option, Predicate, Schema, Stream } from "effect";
import {
  type Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { promisify } from "node:util";
import { createGunzip, gunzip } from "node:zlib";
import { Relocation } from "../sessions/Relocation.ts";
import { authorize } from "../tokens/Authenticated.ts";
import { isMoveId, Packs } from "./Packs.ts";
import { Snapshots } from "./Snapshots.ts";

const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status });

const noMove = refused(404, "No such move for this machine");

// A worker reads a 404 with no `error` as a server from before the route
const noSnapshot = refused(404, "No copy to keep for that session");

const snapshotRoute = "/api/sessions/:session/snapshot";

/** The most a gzipped copy may open to, above the largest pack a move takes. */
const mostOpened = 256 * 1024 * 1024;

const decodeCopy = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([SnapshotSkipped, Pack])),
);

const decodeLeft = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const unzip = promisify(gunzip);

/** A body that's no copy. It carries nothing of the body, so it can't say what it held. */
class NotACopy extends Data.TaggedError("NotACopy") {}

/** A pack as it arrives, unzipped off the main thread, failing when it breaks off, holds nothing or opens too far. */
const opened = <E>(
  body: Stream.Stream<Uint8Array, E>,
  gzipped: boolean,
): Stream.Stream<Uint8Array, NotACopy> => {
  let total = 0;

  return (
    gzipped ? BunStream.pipeThroughSimple(body, () => createGunzip()) : body
  ).pipe(
    Stream.mapError(() => new NotACopy()),
    Stream.mapEffect((chunk) => {
      total += chunk.length;

      return total > mostOpened
        ? Effect.fail(new NotACopy())
        : Effect.succeed(chunk);
    }),
    Stream.concat(
      Stream.suspend(() =>
        total === 0 ? Stream.fail(new NotACopy()) : Stream.empty,
      ),
    ),
  );
};

const notACopy = refused(400, "That isn't a copy of a session");

const path = "/api/moves/:move/pack";

/** The move, when it's going on and `side` of it is the caller's machine. */
const movingFor = Effect.fnUntraced(function* (
  headers: Headers.Headers,
  move: string,
  side: "from" | "to",
) {
  const caller = yield* authorize(headers, "worker");

  if (caller.machine === undefined || !isMoveId(move)) return undefined;

  const { moves } = yield* (yield* Moves).list();
  const found = moves.find((each) => each.id === move);

  const open =
    side === "from"
      ? found?.state === "moving"
      : found?.state === "moving" || found?.state === "waiting";

  return found !== undefined && open && found[side] === caller.machine
    ? found
    : undefined;
});

export const route = Layer.mergeAll(
  HttpRouter.add(
    "PUT",
    snapshotRoute,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { session = "" } = yield* HttpRouter.params;
      const caller = yield* authorize(request.headers, "worker");

      if (caller.machine === undefined || !isMoveId(session)) return noSnapshot;

      const sessions = yield* Sessions;

      // Asked before the body is read, and again once it's in, under the lock
      const still = sessions
        .get({ session: SessionId.make(session) })
        .pipe(
          Effect.option,
          Effect.map(
            Option.exists(
              (found) =>
                found.state !== "ended" &&
                found.role !== "coordinator" &&
                found.owner.run === undefined &&
                found.machine === caller.machine,
            ),
          ),
        );

      if (!(yield* still)) return noSnapshot;

      const id = SessionId.make(session);
      const snapshots = yield* Snapshots;
      const gzipped = request.headers["content-encoding"] === "gzip";
      const left = request.headers[snapshotLeftHeader];

      let written: boolean;

      if (left !== undefined) {
        const names = yield* Effect.try(() => decodeURIComponent(left)).pipe(
          Effect.flatMap(decodeLeft),
          Effect.option,
        );

        if (Option.isNone(names)) return notACopy;

        const kept = yield* snapshots
          .keep({
            session: id,
            machine: caller.machine,
            pack: opened(request.stream, gzipped),
            left: names.value,
            still,
          })
          .pipe(
            Effect.map(Option.some),
            Effect.catchTags({
              NotACopy: () => Effect.succeed(Option.none<boolean>()),
              WrongCopy: () => Effect.succeed(Option.none<boolean>()),
            }),
            Effect.orDie,
          );

        if (Option.isNone(kept)) return notACopy;

        written = kept.value;
      } else {
        // A worker from before the header, or why there's no copy
        const body = yield* request.arrayBuffer.pipe(
          Effect.flatMap((buffer) =>
            Effect.tryPromise(async () =>
              gzipped
                ? await unzip(buffer, { maxOutputLength: mostOpened })
                : new Uint8Array(buffer),
            ),
          ),
          Effect.option,
        );

        const copy = Option.isNone(body)
          ? Option.none()
          : yield* decodeCopy(new TextDecoder().decode(body.value)).pipe(
              Effect.option,
            );

        if (Option.isNone(body) || Option.isNone(copy)) return notACopy;

        if (Predicate.hasProperty(copy.value, "skipped"))
          written = yield* snapshots.skip(
            id,
            caller.machine,
            copy.value.skipped,
            still,
          );
        else if (copy.value.sessions.some((each) => each.id === id))
          written = yield* snapshots
            .keep({
              session: id,
              machine: caller.machine,
              pack: Stream.succeed(body.value),
              left: copy.value.folders.flatMap((folder) =>
                Predicate.isTagged(folder, "Git") ? folder.left : [],
              ),
              still,
            })
            .pipe(Effect.orDie);
        else return refused(400, "That copy isn't of this session");
      }

      if (!written) return noSnapshot;

      yield* (yield* Relocation).republish(id);

      return HttpServerResponse.jsonUnsafe({});
    }).pipe(
      Effect.catchTag("Unauthorized", (error) =>
        Effect.succeed(refused(401, error.message)),
      ),
    ),
  ),
  HttpRouter.add(
    "PUT",
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { move = "" } = yield* HttpRouter.params;

      if ((yield* movingFor(request.headers, move, "from")) === undefined)
        return noMove;

      const bytes = yield* (yield* Packs)
        .write(move, request.stream)
        .pipe(Effect.orDie);

      return HttpServerResponse.jsonUnsafe({ bytes });
    }).pipe(
      Effect.catchTag("Unauthorized", (error) =>
        Effect.succeed(refused(401, error.message)),
      ),
    ),
  ),
  HttpRouter.add(
    "GET",
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { move = "" } = yield* HttpRouter.params;

      if ((yield* movingFor(request.headers, move, "to")) === undefined)
        return noMove;

      const kept = yield* (yield* Packs).read(move);

      return Option.isNone(kept)
        ? refused(404, "That move has no pack")
        : HttpServerResponse.stream(kept.value, {
            contentType: "application/json",
          });
    }).pipe(
      Effect.catchTag("Unauthorized", (error) =>
        Effect.succeed(refused(401, error.message)),
      ),
    ),
  ),
);
