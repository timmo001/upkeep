/**
 * GitHub's shapes: webhook events as the server keeps them (de-duplicated by
 * delivery, headers and a few fields, never whole bodies), App tokens, and
 * the Attention cache per remit that feeds each coordinator's GitHub panel,
 * Core included. Rows that ask him also show in Decisions.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  DeliveryId,
  Instant,
  RepoSlug,
  RunId,
  Sha,
} from "../ids.ts";

export const Event = Schema.Struct({
  delivery: DeliveryId,
  event: Schema.NonEmptyString,
  action: Schema.optionalKey(Schema.String),
  repo: RepoSlug,
  sha: Schema.optionalKey(Sha),
  ref: Schema.optionalKey(Schema.String),
  number: Schema.optionalKey(Schema.Int),
  conclusion: Schema.optionalKey(Schema.String),
  workflow: Schema.optionalKey(Schema.String),
  actor: Schema.String,
  bot: Schema.Boolean,
  /** The run whose push this is an echo of, from the push's trailer. */
  madeBy: Schema.optionalKey(RunId),
  receivedAt: Instant,
});

export interface Event extends Schema.Schema.Type<typeof Event> {}

export const Ingested = Schema.Struct({
  accepted: Schema.Int,
  duplicates: Schema.Int,
});

export interface Ingested extends Schema.Schema.Type<typeof Ingested> {}

export const Ingest = Schema.Struct({ events: Schema.Array(Event) });

export interface Ingest extends Schema.Schema.Type<typeof Ingest> {}

export const TokenRequest = Schema.Struct({
  repo: RepoSlug,
  /** What the token is for, which picks the App's permissions. */
  use: Schema.Literals(["read", "push", "comment", "review"]),
});

export interface TokenRequest extends Schema.Schema.Type<typeof TokenRequest> {}

export const Token = Schema.Struct({
  token: Schema.Redacted(Schema.String),
  expiresAt: Instant,
});

export interface Token extends Schema.Schema.Type<typeof Token> {}

export const AttentionKind = Schema.Literals([
  "pull-request",
  "issue",
  "review-request",
  "ci",
  "mention",
  "release",
]);

export type AttentionKind = typeof AttentionKind.Type;

export const AttentionItem = Schema.Struct({
  repo: RepoSlug,
  kind: AttentionKind,
  number: Schema.optionalKey(Schema.Int),
  title: Schema.String,
  url: Schema.NonEmptyString,
  state: Schema.String,
  /** Waiting on him; these also show in Decisions. */
  asksYou: Schema.Boolean,
  coordinator: CoordinatorId,
  updatedAt: Instant,
});

export interface AttentionItem extends Schema.Schema.Type<
  typeof AttentionItem
> {}

export const AttentionOf = Schema.Struct({ coordinator: CoordinatorId });

export interface AttentionOf extends Schema.Schema.Type<typeof AttentionOf> {}

export const EventFilter = Schema.Struct({
  repo: Schema.optionalKey(RepoSlug),
  since: Schema.optionalKey(Instant),
  limit: Schema.Int,
});

export interface EventFilter extends Schema.Schema.Type<typeof EventFilter> {}

export class NoInstallation extends Schema.TaggedError<NoInstallation>()(
  "NoInstallation",
  { repo: RepoSlug },
) {}

/** GitHub refused or failed; `retryAfter` when it said so. */
export class GitHubUnavailable extends Schema.TaggedError<GitHubUnavailable>()(
  "GitHubUnavailable",
  { message: Schema.String, retryAfter: Schema.optionalKey(Instant) },
) {}
