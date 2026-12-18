/**
 * The GitHub service: webhook ingress from the events queue with
 * de-duplication, App tokens for workers, and the Attention cache per remit,
 * Core included. Ingested events fire automations through Runs' gate. The
 * server implements it in `server/src/github/`.
 */
import { Context, type Effect } from "effect";
import type {
  AttentionItem,
  AttentionOf,
  Event,
  EventFilter,
  GitHubUnavailable,
  Ingest,
  Ingested,
  NoInstallation,
  Token,
  TokenRequest,
} from "./Schema.ts";

export interface Interface {
  /** De-duplicates by delivery, keeps the event, and fires its automations. */
  readonly ingest: (input: Ingest) => Effect.Effect<Ingested>;
  readonly events: (input: EventFilter) => Effect.Effect<ReadonlyArray<Event>>;
  readonly token: (
    input: TokenRequest,
  ) => Effect.Effect<Token, NoInstallation | GitHubUnavailable>;
  readonly attention: (
    input: AttentionOf,
  ) => Effect.Effect<ReadonlyArray<AttentionItem>>;
  readonly refreshAttention: (
    input: AttentionOf,
  ) => Effect.Effect<ReadonlyArray<AttentionItem>, GitHubUnavailable>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/github/Service",
) {}
