/**
 * The Inbox service: the one Plannotator client. It sends what he triggered,
 * urgent things and Decisions he chose to send, routes his replies both ways
 * (no reply lost or delivered twice), and withdraws a question once it's
 * answered elsewhere. The server implements it in `server/src/inbox/`;
 * workers watch their machine's door and hand replies to `ingest`.
 */
import { Context, type Effect } from "effect";
import type { HeldNotFound } from "../held/Schema.ts";
import type {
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

export interface Interface {
  /** Every worker's door; the primary one is the only one Upkeep sends through. */
  readonly doors: () => Effect.Effect<ReadonlyArray<Door>>;
  /** Makes this machine's door the primary one; it's the one place that's set. */
  readonly setPrimary: (input: DoorRef) => Effect.Effect<Door, DoorNotFound>;
  readonly send: (
    input: Send,
  ) => Effect.Effect<Sent, InboxUnreachable | ThreadNotFound>;
  /** Send to Inbox: Held's payload, sent as is, and the item marked sent. */
  readonly sendHeld: (
    input: SendHeld,
  ) => Effect.Effect<Sent, HeldNotFound | InboxUnreachable>;
  readonly withdraw: (
    input: Withdraw,
  ) => Effect.Effect<void, InboxUnreachable | ThreadNotFound>;
  readonly ingest: (input: IncomingReply) => Effect.Effect<Routed>;
  /** Marks replies the replaced Upkeep handled, at the switch, so none is routed again. */
  readonly markHandled: (input: MarkHandled) => Effect.Effect<Marked>;
  readonly threads: (
    input: ThreadFilter,
  ) => Effect.Effect<ReadonlyArray<Thread>>;
  /** A door's list of what waits on the user, kept in memory only. */
  readonly report: (input: ReportWaiting) => Effect.Effect<void>;
  /** What waits on the user, from one door's last list. */
  readonly waiting: () => Effect.Effect<Waiting>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/inbox/Service",
) {}
