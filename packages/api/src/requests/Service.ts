/**
 * The Requests service: a light user's thread, or the user's own, and their
 * words going to a coordinator. The server implements it in
 * `server/src/requests/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type {
  Home,
  Message,
  NotDelivered,
  Replied,
  Reply,
  RequestNotFound,
  Send,
  Thread,
} from "./Schema.ts";

export interface Interface {
  readonly list: (input: Thread) => Effect.Effect<ReadonlyArray<Message>>;
  /** The thread as it is, then each message as it arrives, ending when it starts from scratch. */
  readonly changes: (input: Thread) => Stream.Stream<Message>;
  /** Keeps the caller's words and wakes a coordinator with them: General for the user's own, the one Settings picks otherwise. */
  readonly send: (input: Send) => Effect.Effect<Message, NotDelivered>;
  readonly reply: (
    input: Reply,
  ) => Effect.Effect<Replied, RequestNotFound | NotDelivered>;
  /** Starts the caller's thread from scratch: what's in it is kept, but no longer read. */
  readonly fresh: () => Effect.Effect<void>;
  readonly home: () => Effect.Effect<Home>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/requests/Service",
) {}
