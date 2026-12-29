/**
 * The GitHub service: webhook ingress from the events queue with
 * de-duplication, App tokens for workers, the Attention cache per remit,
 * Core included, and Shepherd's records: the pull requests handed to it,
 * how it lands fixes on each, and what it did. Ingested events fire
 * automations through Runs' gate. The server implements it in
 * `server/src/github/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type {
  AddShepherd,
  AttentionChange,
  AttentionItem,
  AttentionOf,
  Event,
  EventFilter,
  GitHubUnavailable,
  Ingest,
  Ingested,
  NewShepherdEvent,
  NoInstallation,
  NotShepherded,
  RemoveShepherd,
  ShepherdEvent,
  ShepherdEventsOf,
  ShepherdFilter,
  ShepherdPr,
  ShepherdRef,
  ShepherdRefused,
  Token,
  TokenRequest,
  UpdateShepherd,
} from "./Schema.ts";

export interface Interface {
  /** De-duplicates by delivery, keeps the event, and fires its automations. */
  readonly ingest: (input: Ingest) => Effect.Effect<Ingested>;
  readonly events: (input: EventFilter) => Effect.Effect<ReadonlyArray<Event>>;
  readonly token: (
    input: TokenRequest,
  ) => Effect.Effect<Token, NoInstallation | GitHubUnavailable>;
  /**
   * The App's bot as a `Co-authored-by` value, which automatic commits
   * carry. Fails without an App, or when GitHub can't name it.
   */
  readonly coAuthor: () => Effect.Effect<string, GitHubUnavailable>;
  readonly attention: (
    input: AttentionOf,
  ) => Effect.Effect<ReadonlyArray<AttentionItem>>;
  readonly refreshAttention: (
    input: AttentionOf,
  ) => Effect.Effect<ReadonlyArray<AttentionItem>, GitHubUnavailable>;
  /** The coordinator's Attention rows as they change or go, from an in-process pubsub. */
  readonly attentionChanges: (
    input: AttentionOf,
  ) => Stream.Stream<AttentionChange>;
  readonly shepherdList: (
    input: ShepherdFilter,
  ) => Effect.Effect<ReadonlyArray<ShepherdPr>>;
  /**
   * Hands a pull request to Shepherd; adding one already there changes its
   * mode. One on a fork that isn't the user's to push to is refused.
   */
  readonly shepherdAdd: (
    input: AddShepherd,
  ) => Effect.Effect<ShepherdPr, ShepherdRefused>;
  readonly shepherdUpdate: (
    input: UpdateShepherd,
  ) => Effect.Effect<ShepherdPr, NotShepherded>;
  /** Takes it away from Shepherd; its events stay for the timeline. */
  readonly shepherdStop: (
    input: ShepherdRef,
  ) => Effect.Effect<ShepherdPr, NotShepherded>;
  /**
   * Drops the pull request from Shepherd's list once it has merged or closed,
   * and says so in the Log; its events stay for the timeline. Removing one
   * that isn't there does nothing.
   */
  readonly shepherdRemove: (input: RemoveShepherd) => Effect.Effect<void>;
  readonly shepherdRecord: (
    input: NewShepherdEvent,
  ) => Effect.Effect<ShepherdEvent, NotShepherded>;
  readonly shepherdEvents: (
    input: ShepherdEventsOf,
  ) => Effect.Effect<ReadonlyArray<ShepherdEvent>>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/github/Service",
) {}
