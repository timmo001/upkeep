/**
 * The Requests service's RPC group, and `layerRemote`, the service answered
 * by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  Home,
  Message,
  NotDelivered,
  Replied,
  Reply,
  RequestNotFound,
  Send,
  Thread,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("requests.list", {
    payload: Thread,
    success: Schema.Array(Message),
  }),
  Rpc.make("requests.changes", {
    payload: Thread,
    success: Message,
    stream: true,
  }),
  Rpc.make("requests.send", {
    payload: Send,
    success: Message,
    error: NotDelivered,
  }),
  Rpc.make("requests.reply", {
    payload: Reply,
    success: Replied,
    error: Schema.Union([RequestNotFound, NotDelivered]),
  }),
  Rpc.make("requests.fresh"),
  Rpc.make("requests.home", { success: Home }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      list: (input) => call(client["requests.list"](input)),
      changes: (input) => stream(client["requests.changes"](input)),
      send: (input) => call(client["requests.send"](input)),
      reply: (input) => call(client["requests.reply"](input)),
      fresh: () => call(client["requests.fresh"]()),
      home: () => call(client["requests.home"]()),
    });
  }),
);
