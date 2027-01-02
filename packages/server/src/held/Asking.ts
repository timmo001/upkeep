/**
 * Who a permission is asked of, and for how long: a coordinator, which may
 * pass on only what no coordinator can allow. The server's own side of `held`,
 * provided by its layer.
 */
import type {
  Held,
  NewHeld,
  PullCard,
  Recorder,
} from "@upkeep/api/held/Schema";
import type { CoordinatorId, HeldId, SessionId } from "@upkeep/api/ids";
import { Context, Duration, type Effect } from "effect";
import type { make as makeRecords } from "./records.ts";

/** How long a coordinator has a permission before it's denied. */
export const coordinatorTime = Duration.minutes(15);

/** The wait before the first look for permissions whose time is up, and after a failed one. */
export const retryAfter = Duration.seconds(10);

export class Asking extends Context.Service<
  Asking,
  {
    /** Holds an item, giving a permission to `first`, or to General with no record of it; a pull request's own card stays the user's. */
    readonly hold: (
      input: NewHeld,
      first: CoordinatorId | undefined,
    ) => Effect.Effect<Held>;
    /** Whether an item is already held under a key. */
    readonly known: (key: string) => Effect.Effect<boolean>;
    /** Gives the user a permission a coordinator has, saying why; nothing when no coordinator has it. */
    readonly passOn: (
      held: HeldId,
      reason: string,
      by?: Recorder,
    ) => Effect.Effect<Held | undefined>;
    /** Moves a permission to another coordinator, within the same time. */
    readonly handOn: (
      held: HeldId,
      coordinator: CoordinatorId,
    ) => Effect.Effect<Held | undefined>;
    /**
     * Whether only the user may answer a permission: its record is what says
     * so, or there's none that bears its card out.
     */
    readonly theirs: (held: HeldId) => Effect.Effect<boolean>;
    /** Whether no coordinator may allow a permission, judged from its record. */
    readonly barred: (held: HeldId) => Effect.Effect<boolean>;
    /** The key an item is held under. */
    readonly keyOf: (held: HeldId) => Effect.Effect<string>;
    /** The session whose subagent asked for the permission under a card's key, if one did. */
    readonly parentOf: (key: string) => Effect.Effect<SessionId | undefined>;
    /** Whether the record under a card's key asks for the pull request the card carries. */
    readonly asksFor: (key: string, pull: PullCard) => Effect.Effect<boolean>;
    readonly often: ReturnType<typeof makeRecords>["often"];
    /** Drops the answers a session's scripts were given, as it ends. */
    readonly endScripts: (session: string) => Effect.Effect<void>;
  }
>()("upkeep/server/held/Asking") {}
