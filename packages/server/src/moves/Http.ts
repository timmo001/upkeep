/**
 * A move's pack over plain HTTP, too big for a message on a worker's channel:
 * `PUT /api/moves/<move>/pack` from the old machine's worker while the move
 * is packing, `GET` of it by the new machine's worker while the move lands.
 * Each needs a worker token of the machine the move names for it, else 401,
 * and a move that isn't going on, or isn't the machine's to read or write, is
 * a 404. A repeated `PUT` replaces the pack, as a repeated pack does. The path
 * is `movePackPath` in `@upkeep/api/protocol`.
 */
import { Service as Moves } from "@upkeep/api/moves/Service";
import { Effect, Layer, Option } from "effect";
import {
  type Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { isMoveId, Packs } from "./Packs.ts";

const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status });

const noMove = refused(404, "No such move for this machine");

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
