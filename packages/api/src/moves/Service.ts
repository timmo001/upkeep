/**
 * The Moves service: sessions moving between machines. `start` refuses what
 * can't move and answers at once with the move; it goes on in the background
 * on the server, which holds the sessions while a machine is away. The server
 * implements it in `server/src/moves/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type { Move, MoveRef, MoveRefused, Moves, MoveStart } from "./Schema.ts";

export interface Interface {
  readonly start: (input: MoveStart) => Effect.Effect<Move, MoveRefused>;
  readonly list: () => Effect.Effect<Moves>;
  /** Only a waiting move: one that's landing or landed can't be taken back. */
  readonly cancel: (input: MoveRef) => Effect.Effect<Move, MoveRefused>;
  /** Every move as it changes, from an in-process pubsub. */
  readonly changes: () => Stream.Stream<Move>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/moves/Service",
) {}
