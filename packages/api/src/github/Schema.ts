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
  Json,
  RepoSlug,
  RunId,
  Sha,
} from "../ids.ts";

/**
 * The commit trailer Upkeep's pushes carry, `Upkeep-Run: <run id>`. The
 * events Worker reads it from a push's head commit into `Event.madeBy`; the
 * server only ever reads `madeBy`.
 */
export const madeByTrailer = "Upkeep-Run";

export const Event = Schema.Struct({
  delivery: DeliveryId,
  event: Schema.NonEmptyString,
  action: Schema.optionalKey(Schema.String),
  repo: RepoSlug,
  sha: Schema.optionalKey(Sha),
  ref: Schema.optionalKey(Schema.String),
  /**
   * Whether the event's branch is the repository's default branch, from the
   * payload's `repository.default_branch`: a push's ref, a workflow run's or
   * check suite's head branch. Absent for events with no branch of their own.
   */
  defaultBranch: Schema.optionalKey(Schema.Boolean),
  number: Schema.optionalKey(Schema.Int),
  conclusion: Schema.optionalKey(Schema.String),
  workflow: Schema.optionalKey(Schema.String),
  /** The page for what happened, such as a workflow run's. */
  url: Schema.optionalKey(Schema.NonEmptyString),
  /** For releases and package events: what was released. */
  package: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.optionalKey(Schema.NonEmptyString),
  actor: Schema.String,
  bot: Schema.Boolean,
  /** The run whose push this is an echo of, from the push's `Upkeep-Run` trailer. */
  madeBy: Schema.optionalKey(RunId),
  /**
   * Whether a push changed a file a dependency run looks at
   * (`dependencyFiles.ts`); absent when the payload doesn't say what changed.
   */
  dependencies: Schema.optionalKey(Schema.Boolean),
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
  use: Schema.Literals(["read", "ci", "push", "comment", "review", "labels"]),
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

/**
 * One change to a coordinator's Attention rows: an item added or changed, or
 * one gone (a cleared CI failure, a closed pull request), by its `url`.
 */
export const AttentionChange = Schema.TaggedUnion({
  Upsert: { item: AttentionItem },
  Remove: { coordinator: CoordinatorId, url: Schema.NonEmptyString },
});

export type AttentionChange = typeof AttentionChange.Type;

export const EventFilter = Schema.Struct({
  repo: Schema.optionalKey(RepoSlug),
  /** Only this GitHub event, such as `workflow_run`. */
  event: Schema.optionalKey(Schema.NonEmptyString),
  since: Schema.optionalKey(Instant),
  limit: Schema.Int,
});

export interface EventFilter extends Schema.Schema.Type<typeof EventFilter> {}

/**
 * How much Shepherd does without asking on a pull request. Each kind of fix
 * lands as ship, show, ask or follow-up by this setting's row in Shepherd's
 * rows table (W8).
 */
export const ShepherdSetting = Schema.Literals([
  "hands-off",
  "light",
  "standard",
  "strict",
]);

export type ShepherdSetting = typeof ShepherdSetting.Type;

/** When a pull request may be read and fixed: only in work time, or any time. */
export const ShepherdHours = Schema.Literals(["work", "any"]);

export type ShepherdHours = typeof ShepherdHours.Type;

/** A pull request handed to Shepherd. Shepherd is opt in: only these. */
export const ShepherdPr = Schema.Struct({
  repo: RepoSlug,
  number: Schema.Int,
  /** Its own setting; absent takes the repository's. */
  setting: Schema.optionalKey(ShepherdSetting),
  /** Its own hours; absent is `work`. */
  hours: Schema.optionalKey(ShepherdHours),
  state: Schema.Literals([
    "pending",
    "watching",
    "fixing",
    "off-hours",
    "stopped",
  ]),
  /** Why it stopped, while it's stopped. */
  stopped: Schema.optionalKey(Schema.String),
  /** What Shepherd last saw on it and which events a fix took up, for the next watch. */
  seen: Schema.optionalKey(Json),
  addedAt: Instant,
  updatedAt: Instant,
});

export interface ShepherdPr extends Schema.Schema.Type<typeof ShepherdPr> {}

export const ShepherdRef = Schema.Struct({
  repo: RepoSlug,
  number: Schema.Int,
});

export interface ShepherdRef extends Schema.Schema.Type<typeof ShepherdRef> {}

/** How a pull request ended, which is why Shepherd stops looking after it. */
export const ShepherdEnded = Schema.Literals(["merged", "closed"]);

export type ShepherdEnded = typeof ShepherdEnded.Type;

export const RemoveShepherd = Schema.Struct({
  ...ShepherdRef.fields,
  ended: ShepherdEnded,
});

export interface RemoveShepherd extends Schema.Schema.Type<
  typeof RemoveShepherd
> {}

export const ShepherdFilter = Schema.Struct({
  repo: Schema.optionalKey(RepoSlug),
  states: Schema.optionalKey(Schema.Array(ShepherdPr.fields.state)),
});

export interface ShepherdFilter extends Schema.Schema.Type<
  typeof ShepherdFilter
> {}

export const ShepherdEventsOf = Schema.Struct({
  repo: RepoSlug,
  number: Schema.Int,
  limit: Schema.Int,
});

export interface ShepherdEventsOf extends Schema.Schema.Type<
  typeof ShepherdEventsOf
> {}

export const AddShepherd = Schema.Struct({
  repo: RepoSlug,
  number: Schema.Int,
  setting: Schema.optionalKey(ShepherdSetting),
  hours: Schema.optionalKey(ShepherdHours),
  /**
   * Only for imported pull requests, which keep their original time. An add
   * that carries it is an import: it writes no Log row and queues no runs.
   */
  at: Schema.optionalKey(Instant),
});

export interface AddShepherd extends Schema.Schema.Type<typeof AddShepherd> {}

export const UpdateShepherd = Schema.Struct({
  repo: RepoSlug,
  number: Schema.Int,
  setting: Schema.optionalKey(ShepherdSetting),
  hours: Schema.optionalKey(ShepherdHours),
  state: Schema.optionalKey(ShepherdPr.fields.state),
  stopped: Schema.optionalKey(Schema.String),
  seen: Schema.optionalKey(Json),
});

export interface UpdateShepherd extends Schema.Schema.Type<
  typeof UpdateShepherd
> {}

/**
 * Something Shepherd saw or did on a pull request, for its timeline: a
 * review, comment, check or conflict it noticed (with who and whether
 * they're trusted), or a fix it landed, held, skipped or failed.
 */
export const ShepherdEvent = Schema.Struct({
  key: Schema.NonEmptyString,
  repo: RepoSlug,
  number: Schema.Int,
  kind: Schema.Literals(["noticed", "fixed", "held", "skipped", "failed"]),
  text: Schema.NonEmptyString,
  url: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  trusted: Schema.optionalKey(Schema.Boolean),
  run: Schema.optionalKey(RunId),
  at: Instant,
});

export interface ShepherdEvent extends Schema.Schema.Type<
  typeof ShepherdEvent
> {}

export const NewShepherdEvent = Schema.Struct({
  /** Repeating a key records nothing new. */
  key: Schema.NonEmptyString,
  repo: RepoSlug,
  number: Schema.Int,
  kind: ShepherdEvent.fields.kind,
  text: Schema.NonEmptyString,
  url: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  trusted: Schema.optionalKey(Schema.Boolean),
  run: Schema.optionalKey(RunId),
  /** Only for imported events. */
  at: Schema.optionalKey(Instant),
});

export interface NewShepherdEvent extends Schema.Schema.Type<
  typeof NewShepherdEvent
> {}

export class NotShepherded extends Schema.TaggedError<NotShepherded>()(
  "NotShepherded",
  { repo: RepoSlug, number: Schema.Int },
) {}

/** Shepherd won't take a pull request on: it couldn't push to its branch, or couldn't tell. */
export class ShepherdRefused extends Schema.TaggedError<ShepherdRefused>()(
  "ShepherdRefused",
  { repo: RepoSlug, number: Schema.Int, reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

export class NoInstallation extends Schema.TaggedError<NoInstallation>()(
  "NoInstallation",
  { repo: RepoSlug },
) {}

/** GitHub refused or failed; `retryAfter` when it said so. */
export class GitHubUnavailable extends Schema.TaggedError<GitHubUnavailable>()(
  "GitHubUnavailable",
  { message: Schema.String, retryAfter: Schema.optionalKey(Instant) },
) {}

/**
 * What the server's `GitHubUnavailable` says when GitHub refused to make a
 * token because the App's installation isn't granted what the use asks for.
 * That doesn't pass by waiting, so a worker doesn't retry it, and a heal
 * reads it as a permission the user can approve.
 */
export const notGrantedPhrase = "installation doesn't grant";

export const isNotGranted = (message: string) =>
  message.includes(notGrantedPhrase);
