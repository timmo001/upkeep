/**
 * The Notifier service: phone and desktop pushes from one decider. Phone
 * pushes go out as web pushes from the server; desktop ones go to a worker,
 * which shows them. The server implements it in `server/src/notifier/`.
 */
import { Context, type Effect } from "effect";
import type { MachineNotFound } from "../machines/Schema.ts";
import type {
  Computer,
  Decision,
  Notification,
  SetCategories,
  Subscribed,
  Subscription,
  SubscriptionNotFound,
  SubscriptionRef,
} from "./Schema.ts";

export interface Interface {
  readonly notify: (input: Notification) => Effect.Effect<Decision>;
  readonly subscribe: (input: Subscription) => Effect.Effect<Subscribed>;
  readonly unsubscribe: (
    input: SubscriptionRef,
  ) => Effect.Effect<void, SubscriptionNotFound>;
  readonly subscriptions: () => Effect.Effect<ReadonlyArray<Subscribed>>;
  /** Changes the groups one device gets. */
  readonly setCategories: (
    input: SetCategories,
  ) => Effect.Effect<Subscribed, SubscriptionNotFound>;
  /** The computers that can show pop-ups, connected or not. */
  readonly computers: () => Effect.Effect<ReadonlyArray<Computer>>;
  /** Turns a computer's pop-ups on or off, and picks their groups. */
  readonly setComputer: (
    input: Computer,
  ) => Effect.Effect<Computer, MachineNotFound>;
  /** The server's VAPID public key, for the dashboard to subscribe with. */
  readonly publicKey: () => Effect.Effect<string>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/notifier/Service",
) {}
