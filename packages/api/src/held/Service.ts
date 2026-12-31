/**
 * The Held service: one queue of everything waiting on him, shown as
 * Decisions. The first answer stands, from the dashboard, the Inbox, a
 * session or the CLI; the item's owner is told. The server implements it in
 * `server/src/held/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type {
  AlreadyAnswered,
  AnswerHeld,
  AskedOutcome,
  Held,
  HeldClosed,
  HeldFilter,
  HeldNotFound,
  HeldRef,
  InboxPayload,
  InvalidAnswer,
  StoreFailed,
  MarkSent,
  NewHeld,
  PermissionRecord,
  PermissionRecordFilter,
  StandingAnswer,
  StandingAnswerRef,
  RecordedPermission,
  ReviewDetail,
  SettlePull,
  PullFills,
  SettledPermission,
  WithdrawHeld,
} from "./Schema.ts";

export interface Interface {
  /** Holds an item, superseding the ones it names. */
  readonly hold: (input: NewHeld) => Effect.Effect<Held>;
  /**
   * How an approved pull request ended. Once only: the first stands. `again`
   * holds a new card for it and answers with that.
   */
  readonly settlePull: (input: SettlePull) => Effect.Effect<Held, HeldNotFound>;
  /** The blanks a worker needs as it settles that pull request's card. */
  readonly pullFills: (
    input: HeldRef,
  ) => Effect.Effect<PullFills, HeldNotFound>;
  readonly get: (input: HeldRef) => Effect.Effect<Held, HeldNotFound>;
  /** In the pure held order: urgent, then oldest asks, then the rest. */
  readonly list: (input: HeldFilter) => Effect.Effect<ReadonlyArray<Held>>;
  readonly answer: (
    input: AnswerHeld,
  ) => Effect.Effect<
    Held,
    HeldNotFound | AlreadyAnswered | HeldClosed | InvalidAnswer
  >;
  /**
   * Takes an open item back; one already closed is returned unchanged. Over
   * RPC an agent's pull-back of an item that isn't open is refused instead,
   * with the answer that stood or the state it closed in.
   */
  readonly withdraw: (
    input: WithdrawHeld,
  ) => Effect.Effect<Held, HeldNotFound | AlreadyAnswered | HeldClosed>;
  /** A `review` item's stored change, apart from the item; null when it has none. */
  readonly detail: (
    input: HeldRef,
  ) => Effect.Effect<ReviewDetail | null, HeldNotFound>;
  /** The Send to Inbox message, made without an agent. */
  readonly inboxPayload: (
    input: HeldRef,
  ) => Effect.Effect<InboxPayload, HeldNotFound>;
  readonly markSent: (input: MarkSent) => Effect.Effect<Held, HeldNotFound>;
  /** Writes down a permission request, in any session, for the audit; no card. */
  readonly asked: (
    input: RecordedPermission,
  ) => Effect.Effect<AskedOutcome, StoreFailed>;
  /**
   * How a request ended. Its open card, if it has one, is answered with
   * OpenCode's reply, or withdrawn without one.
   */
  readonly settled: (
    input: SettledPermission,
  ) => Effect.Effect<void, StoreFailed>;
  /** The records, one line per event, oldest request first. */
  readonly records: (
    input: PermissionRecordFilter,
  ) => Effect.Effect<ReadonlyArray<PermissionRecord>, StoreFailed>;
  /** The lasting answers in force, newest first. */
  readonly standing: () => Effect.Effect<
    ReadonlyArray<StandingAnswer>,
    StoreFailed
  >;
  /** Takes one back; one already gone is left as it is. */
  readonly removeStanding: (
    input: StandingAnswerRef,
  ) => Effect.Effect<void, StoreFailed>;
  /** Every change, for the dashboard's Decisions and the Inbox's withdraws. */
  readonly changes: () => Stream.Stream<Held>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/held/Service",
) {}
