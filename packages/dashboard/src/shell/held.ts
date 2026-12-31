/**
 * The open held items, followed once for the whole page: the header's count,
 * the Needs-you column and the left column's "waiting on a permission" all
 * read them from `heldContext` rather than each opening `held.changes` of
 * their own. The feed subscribes first, then loads `held.list` of open items
 * and applies any change that landed in between over it, so nothing held
 * between the two is missed; after that it applies one item at a time. A
 * dropped stream reconnects and loads the list again. `connection` says
 * whether the server answers the page's token. An open item an agent pulls
 * back, or that a session records his answer to, is announced in a toast
 * with who and why as it leaves.
 */
import { createContext } from "@lit/context";
import {
  type Held,
  pulledBackLine,
  recordedLine,
} from "@upkeep/api/held/Schema";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import * as HeldService from "@upkeep/api/held/Service";
import type { Whoami } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { unauthorized } from "@upkeep/api/remote";
import { type Cause, Effect, Fiber, Option, Schedule, Stream } from "effect";
import { applyHeld } from "../decisions/view.ts";
import type { Remote } from "./remote.ts";

export type Connection =
  "connecting" | "connected" | "refused" | "unreachable" | "unpaired";

export interface OpenHeld {
  readonly items: ReadonlyArray<Held>;
  readonly connection: Connection;
  /** This page's own sign-in, which says whether it answers a request on the user's list. */
  readonly signIn?: Whoami;
}

export const emptyHeld: OpenHeld = { items: [], connection: "unpaired" };

export const heldContext = createContext<OpenHeld>(Symbol("upkeep.held"));

/** How many handovers no coordinator has read, followed once for the page. */
export const handoverContext = createContext<number>(
  Symbol("upkeep.handovers"),
);

/**
 * How many things need him: every open held item that isn't with a
 * coordinator and every unread handover.
 * The header's jump count, the phone's Needs-you button and the Needs-you
 * heading all show this one number.
 */
export const needCount = (
  items: ReadonlyArray<Held>,
  handovers: number,
): number =>
  items.filter((item) => item.withCoordinator === undefined).length + handovers;

/** Follows the open held items on `remote` and hands each new state to `emit`. */
export class HeldFeed {
  private watching: Fiber.Fiber<void> | undefined;
  private state: OpenHeld = emptyHeld;

  constructor(private readonly emit: (state: OpenHeld) => void) {}

  private set(state: OpenHeld) {
    this.state = state;
    this.emit(state);
  }

  stop() {
    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  start(remote: Remote | undefined) {
    this.stop();

    if (remote === undefined) {
      this.set({ items: [], connection: "unpaired" });

      return;
    }

    this.set({ items: this.state.items, connection: "connecting" });

    const take = (item: Held) => {
      const items = applyHeld(this.state.items, item);

      if (items === this.state.items) return;

      const pulled = pulledBackLine(item);
      const recorded = recordedLine(item.answer);

      // An agent's pull-back, or an answer a session recorded for him, is
      // said out loud, never a silent disappearance nor his own answer
      if (pulled !== undefined)
        toast(`${item.title}: ${pulled}`, {
          tone: "warning",
          key: "decision",
        });
      else if (recorded !== undefined)
        toast(`${item.title}: ${recorded}`, { key: "decision" });

      this.set({ ...this.state, items });
    };

    const failed = (cause: Cause.Cause<unknown>) => {
      this.set({
        ...this.state,
        connection: Option.isSome(unauthorized(cause))
          ? "refused"
          : "unreachable",
      });
    };

    const follow = Effect.gen({ self: this }, function* () {
      const held = yield* HeldService.Service;
      // Changes that land before the list does are applied over it
      const early: Array<Held> = [];
      let listed = false;

      const following = yield* held.changes().pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => (listed ? take(item) : early.push(item))),
        ),
        Effect.forkChild({ startImmediately: true }),
      );

      const open = yield* held.list({ states: ["open"] });

      const signIn = yield* Effect.flatMap(Infra.Service, (infra) =>
        infra.whoami(),
      ).pipe(Effect.option);

      this.set({
        items: applyAll(
          open.filter((item) => item.state === "open"),
          [],
        ),
        connection: "connected",
        ...(Option.isSome(signIn) && { signIn: signIn.value }),
      });

      for (const item of early) take(item);

      listed = true;

      yield* Fiber.join(following);
    }).pipe(
      Effect.tapCause((cause) => Effect.sync(() => failed(cause))),
      Effect.sandbox,
      // A refused token stays refused until the page pairs again
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      // A stream the server ended reconnects and loads the list again
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );

    this.watching = remote.runFork(follow);
  }
}

/** The open items in `HeldOrder`, whatever order the server listed them in. */
const applyAll = (
  open: ReadonlyArray<Held>,
  from: ReadonlyArray<Held>,
): ReadonlyArray<Held> =>
  open.reduce((list, item) => applyHeld(list, item), from);
