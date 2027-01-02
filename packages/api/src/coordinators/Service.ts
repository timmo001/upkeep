/**
 * The Coordinators service: the seven records, their descriptions and
 * remits, routing, the messages between them, briefs, and fresh-session
 * handovers. There is no "newest coordinator": anything `route` can't place
 * goes to General. The server implements it in `server/src/coordinators/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type {
  AlreadyDeclined,
  AttachSession,
  Brief,
  CannotRetire,
  CannotSleep,
  CheckpointRequest,
  Coordinator,
  CoordinatorChange,
  CoordinatorExists,
  BadMachineList,
  CoordinatorNotFound,
  CoordinatorRef,
  CoordinatorRetired,
  Decline,
  FreshSession,
  Message,
  MessageClosed,
  MessageNotFound,
  MessageRef,
  MessagesOf,
  NewCoordinator,
  RemitClash,
  Reply,
  Retire,
  SleepRequest,
  Routed,
  RouteSubject,
  Send,
  SetStatus,
  Tile,
  UpdateCoordinator,
} from "./Schema.ts";
import type { LinkFailed, NoRunner, Session } from "../sessions/Schema.ts";
import type { NotDelivered } from "../requests/Schema.ts";

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Coordinator>>;
  readonly get: (
    input: CoordinatorRef,
  ) => Effect.Effect<Coordinator, CoordinatorNotFound>;
  /** General suggests a new coordinator; he adds it. */
  readonly create: (
    input: NewCoordinator,
  ) => Effect.Effect<
    Coordinator,
    CoordinatorExists | RemitClash | BadMachineList
  >;
  readonly update: (
    input: UpdateCoordinator,
  ) => Effect.Effect<
    Coordinator,
    CoordinatorNotFound | RemitClash | BadMachineList
  >;
  /** Deterministic: the pure `route` over the remits and open work. */
  readonly route: (input: RouteSubject) => Effect.Effect<Routed>;
  /** A handover, FYI or ask. An FYI is read, never woken on. */
  readonly send: (
    input: Send,
  ) => Effect.Effect<Message, CoordinatorNotFound | CoordinatorRetired>;
  readonly reply: (
    input: Reply,
  ) => Effect.Effect<Message, MessageNotFound | MessageClosed>;
  readonly accept: (
    input: MessageRef,
  ) => Effect.Effect<Message, MessageNotFound | MessageClosed>;
  /** Declines once, with a reason; the handover then bounces to General. */
  readonly decline: (
    input: Decline,
  ) => Effect.Effect<
    Message,
    MessageNotFound | MessageClosed | AlreadyDeclined
  >;
  readonly markRead: (
    input: MessageRef,
  ) => Effect.Effect<void, MessageNotFound>;
  readonly messages: (
    input: MessagesOf,
  ) => Effect.Effect<ReadonlyArray<Message>, CoordinatorNotFound>;
  readonly brief: (
    input: CoordinatorRef,
  ) => Effect.Effect<Brief, CoordinatorNotFound>;
  /**
   * The coordinator's status: with `tiles` they replace its whole set,
   * without they only read. Either way the answer is what the dashboard
   * shows: the rows Upkeep fills first, then the coordinator's own that
   * still last.
   */
  readonly status: (
    input: SetStatus,
  ) => Effect.Effect<ReadonlyArray<Tile>, CoordinatorNotFound>;
  readonly attachSession: (
    input: AttachSession,
  ) => Effect.Effect<Coordinator, CoordinatorNotFound>;
  /**
   * Starts a new session from the coordinator's saved state page (and any
   * handover text), moves its running workers to it and archives its idle
   * sessions; the old one stays readable unless it still has a running
   * subagent.
   */
  readonly freshSession: (
    input: FreshSession,
  ) => Effect.Effect<
    Session,
    | CoordinatorNotFound
    | CoordinatorRetired
    | NoRunner
    | LinkFailed
    | NotDelivered
  >;
  /**
   * Asks the coordinator to save its state and start fresh: it's woken with
   * the closure prompt, and its checkpoint is pending until it calls
   * `freshSession` (or 15 minutes pass). A repeat while one is pending
   * changes nothing.
   */
  readonly checkpoint: (
    input: CheckpointRequest,
  ) => Effect.Effect<
    Coordinator,
    CoordinatorNotFound | CoordinatorRetired | NoRunner
  >;
  /**
   * Archives an area coordinator's session and marks it asleep, keeping
   * `session` on the archived one; the next thing sent to it, or a
   * `freshSession`, starts a new one. Asleep already changes nothing.
   */
  readonly sleep: (
    input: SleepRequest,
  ) => Effect.Effect<
    Coordinator,
    CoordinatorNotFound | CoordinatorRetired | CannotSleep
  >;
  readonly retire: (
    input: Retire,
  ) => Effect.Effect<Coordinator, CoordinatorNotFound | CannotRetire>;
  /** Records and messages as they change, from an in-process pubsub. */
  readonly changes: () => Stream.Stream<CoordinatorChange>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/coordinators/Service",
) {}
