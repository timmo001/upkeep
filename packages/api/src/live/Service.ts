/**
 * The Live service: the live view of every running session, run and check,
 * with why it's running and why it's still there. `changes` streams
 * incremental updates so the dashboard never refetches the whole view.
 * Keys are `session:<id>`, `run:<id>` and `check:<id>`. The server
 * implements it in `server/src/live/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type {
  Explained,
  LiveChange,
  LiveFilter,
  LiveItem,
  LiveItemGone,
  LiveKey,
} from "./Schema.ts";

export interface Interface {
  readonly snapshot: (
    input: LiveFilter,
  ) => Effect.Effect<ReadonlyArray<LiveItem>>;
  /** Upserts and removals after the snapshot, in order. */
  readonly changes: (input: LiveFilter) => Stream.Stream<LiveChange>;
  readonly explain: (input: LiveKey) => Effect.Effect<Explained, LiveItemGone>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/live/Service",
) {}
