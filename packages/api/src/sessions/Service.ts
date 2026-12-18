/**
 * The Sessions service: every agent session Upkeep starts or links, with its
 * owner chain. A worker's worker inherits its work and coordinator; a
 * session with neither a parent nor work is General's, flagged, and shows
 * in Decisions. There is no "newest coordinator" path: a link that can't
 * place a session fails with `LinkFailed`. Compaction and periodic fresh
 * sessions are started here; the plugin only rebuilds the brief. The server
 * implements it in `server/src/sessions/`.
 */
import { Context, type Effect } from "effect";
import type { CoordinatorNotFound } from "../coordinators/Schema.ts";
import type { WorkNotFound } from "../work/Schema.ts";
import type {
  Fresh,
  Link,
  LinkFailed,
  NoRunner,
  Observed,
  Owner,
  Session,
  SessionEnded,
  SessionFilter,
  SessionNotFound,
  SessionRef,
  StartSpec,
  Wake,
} from "./Schema.ts";

export interface Interface {
  /** Places the session in the owner chain, then asks a machine to run it. */
  readonly start: (
    input: StartSpec,
  ) => Effect.Effect<
    Session,
    LinkFailed | NoRunner | WorkNotFound | CoordinatorNotFound
  >;
  readonly get: (input: SessionRef) => Effect.Effect<Session, SessionNotFound>;
  readonly list: (
    input: SessionFilter,
  ) => Effect.Effect<ReadonlyArray<Session>>;
  readonly ownerOf: (
    input: SessionRef,
  ) => Effect.Effect<Owner, SessionNotFound>;
  /** Puts a session started outside Upkeep into the owner chain. */
  readonly link: (input: Link) => Effect.Effect<Session, LinkFailed>;
  readonly wake: (
    input: Wake,
  ) => Effect.Effect<void, SessionNotFound | SessionEnded | NoRunner>;
  /** Asks the session to compact; the plugin rebuilds its brief after. */
  readonly compact: (
    input: SessionRef,
  ) => Effect.Effect<void, SessionNotFound | SessionEnded | NoRunner>;
  /** Starts a successor from a handover; the old session stays readable. */
  readonly fresh: (
    input: Fresh,
  ) => Effect.Effect<Session, SessionNotFound | NoRunner>;
  readonly end: (input: SessionRef) => Effect.Effect<void, SessionNotFound>;
  /** A worker's report of what it saw on a session. */
  readonly observe: (
    input: Observed,
  ) => Effect.Effect<Session, SessionNotFound>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/sessions/Service",
) {}
