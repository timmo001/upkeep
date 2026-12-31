/**
 * The Held service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  AlreadyAnswered,
  AnswerHeld,
  EscalateHeld,
  AskedOutcome,
  AskedPermission,
  Held,
  HeldClosed,
  HeldFilter,
  HeldNotFound,
  HeldRef,
  InboxPayload,
  InvalidAnswer,
  MarkSent,
  NewHeld,
  PullRefused,
  PermissionRecord,
  PermissionRecordFilter,
  StandingAnswer,
  StandingAnswerRef,
  StoreFailed,
  ReviewDetail,
  SettlePull,
  PullFills,
  SettledPermission,
  WithdrawHeld,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("held.hold", {
    payload: NewHeld,
    success: Held,
    error: PullRefused,
  }),
  Rpc.make("held.settlePull", {
    payload: SettlePull,
    success: Held,
    error: HeldNotFound,
  }),
  Rpc.make("held.pullFills", {
    payload: HeldRef,
    success: PullFills,
    error: HeldNotFound,
  }),
  Rpc.make("held.get", {
    payload: HeldRef,
    success: Held,
    error: HeldNotFound,
  }),
  Rpc.make("held.list", { payload: HeldFilter, success: Schema.Array(Held) }),
  Rpc.make("held.answer", {
    payload: AnswerHeld,
    success: Held,
    error: Schema.Union([
      HeldNotFound,
      AlreadyAnswered,
      HeldClosed,
      InvalidAnswer,
    ]),
  }),
  Rpc.make("held.withdraw", {
    payload: WithdrawHeld,
    success: Held,
    error: Schema.Union([HeldNotFound, AlreadyAnswered, HeldClosed]),
  }),
  Rpc.make("held.detail", {
    payload: HeldRef,
    success: Schema.NullOr(ReviewDetail),
    error: HeldNotFound,
  }),
  Rpc.make("held.inboxPayload", {
    payload: HeldRef,
    success: InboxPayload,
    error: HeldNotFound,
  }),
  Rpc.make("held.markSent", {
    payload: MarkSent,
    success: Held,
    error: HeldNotFound,
  }),
  Rpc.make("held.asked", {
    payload: AskedPermission,
    success: AskedOutcome,
    error: StoreFailed,
  }),
  Rpc.make("held.settled", {
    payload: SettledPermission,
    error: StoreFailed,
  }),
  Rpc.make("held.escalate", {
    payload: EscalateHeld,
    success: Held,
    error: Schema.Union([HeldNotFound, InvalidAnswer, StoreFailed]),
  }),
  Rpc.make("held.records", {
    payload: PermissionRecordFilter,
    success: Schema.Array(PermissionRecord),
    error: StoreFailed,
  }),
  Rpc.make("held.standing", {
    success: Schema.Array(StandingAnswer),
    error: StoreFailed,
  }),
  Rpc.make("held.removeStanding", {
    payload: StandingAnswerRef,
    error: StoreFailed,
  }),
  Rpc.make("held.changes", { success: Held, stream: true }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      // Only an agent's call carries a `pull`, and it goes over the CLI
      hold: (input) =>
        call(client["held.hold"](input)).pipe(
          Effect.catchTag("PullRefused", Effect.die),
        ),
      settlePull: (input) => call(client["held.settlePull"](input)),
      get: (input) => call(client["held.get"](input)),
      list: (input) => call(client["held.list"](input)),
      answer: (input) => call(client["held.answer"](input)),
      withdraw: (input) => call(client["held.withdraw"](input)),
      detail: (input) => call(client["held.detail"](input)),
      pullFills: (input) => call(client["held.pullFills"](input)),
      inboxPayload: (input) => call(client["held.inboxPayload"](input)),
      markSent: (input) => call(client["held.markSent"](input)),
      // The server adds the machine and whose session it is
      asked: (input) => call(client["held.asked"](input)),
      settled: (input) => call(client["held.settled"](input)),
      records: (input) => call(client["held.records"](input)),
      standing: () => call(client["held.standing"]()),
      removeStanding: (input) => call(client["held.removeStanding"](input)),
      changes: () => stream(client["held.changes"]()),
    });
  }),
);
