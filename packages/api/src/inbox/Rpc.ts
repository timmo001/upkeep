/**
 * The Inbox service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { HeldNotFound } from "../held/Schema.ts";
import { Authenticated } from "../auth.ts";
import { call } from "../remote.ts";
import {
  Door,
  DoorNotFound,
  DoorRef,
  IncomingReply,
  InboxUnreachable,
  Marked,
  MarkHandled,
  ReportWaiting,
  Routed,
  Send,
  SendHeld,
  Sent,
  Thread,
  ThreadFilter,
  ThreadNotFound,
  Waiting,
  Withdraw,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("inbox.doors", { success: Schema.Array(Door) }),
  Rpc.make("inbox.setPrimary", {
    payload: DoorRef,
    success: Door,
    error: DoorNotFound,
  }),
  Rpc.make("inbox.send", {
    payload: Send,
    success: Sent,
    error: Schema.Union([InboxUnreachable, ThreadNotFound]),
  }),
  Rpc.make("inbox.sendHeld", {
    payload: SendHeld,
    success: Sent,
    error: Schema.Union([HeldNotFound, InboxUnreachable]),
  }),
  Rpc.make("inbox.withdraw", {
    payload: Withdraw,
    error: Schema.Union([InboxUnreachable, ThreadNotFound]),
  }),
  Rpc.make("inbox.ingest", { payload: IncomingReply, success: Routed }),
  Rpc.make("inbox.markHandled", { payload: MarkHandled, success: Marked }),
  Rpc.make("inbox.threads", {
    payload: ThreadFilter,
    success: Schema.Array(Thread),
  }),
  Rpc.make("inbox.report", { payload: ReportWaiting }),
  Rpc.make("inbox.waiting", { success: Waiting }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      doors: () => call(client["inbox.doors"]()),
      setPrimary: (input) => call(client["inbox.setPrimary"](input)),
      send: (input) => call(client["inbox.send"](input)),
      sendHeld: (input) => call(client["inbox.sendHeld"](input)),
      withdraw: (input) => call(client["inbox.withdraw"](input)),
      ingest: (input) => call(client["inbox.ingest"](input)),
      markHandled: (input) => call(client["inbox.markHandled"](input)),
      threads: (input) => call(client["inbox.threads"](input)),
      report: (input) => call(client["inbox.report"](input)),
      waiting: () => call(client["inbox.waiting"]()),
    });
  }),
);
