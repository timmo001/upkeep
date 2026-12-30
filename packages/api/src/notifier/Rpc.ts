/**
 * The Notifier service's RPC group, and `layerRemote`, the service answered
 * by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { MachineNotFound } from "../machines/Schema.ts";
import { call } from "../remote.ts";
import {
  Computer,
  Decision,
  Notification,
  SetCategories,
  Subscribed,
  Subscription,
  SubscriptionNotFound,
  SubscriptionRef,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("notifier.notify", { payload: Notification, success: Decision }),
  Rpc.make("notifier.subscribe", {
    payload: Subscription,
    success: Subscribed,
  }),
  Rpc.make("notifier.unsubscribe", {
    payload: SubscriptionRef,
    error: SubscriptionNotFound,
  }),
  Rpc.make("notifier.subscriptions", { success: Schema.Array(Subscribed) }),
  Rpc.make("notifier.setCategories", {
    payload: SetCategories,
    success: Subscribed,
    error: SubscriptionNotFound,
  }),
  Rpc.make("notifier.computers", { success: Schema.Array(Computer) }),
  Rpc.make("notifier.setComputer", {
    payload: Computer,
    success: Computer,
    error: MachineNotFound,
  }),
  Rpc.make("notifier.publicKey", { success: Schema.String }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      notify: (input) => call(client["notifier.notify"](input)),
      subscribe: (input) => call(client["notifier.subscribe"](input)),
      unsubscribe: (input) => call(client["notifier.unsubscribe"](input)),
      subscriptions: () => call(client["notifier.subscriptions"]()),
      setCategories: (input) => call(client["notifier.setCategories"](input)),
      computers: () => call(client["notifier.computers"]()),
      setComputer: (input) => call(client["notifier.setComputer"](input)),
      publicKey: () => call(client["notifier.publicKey"]()),
    });
  }),
);
