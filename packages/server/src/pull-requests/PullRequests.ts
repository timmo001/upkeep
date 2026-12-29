/**
 * The Pull requests sheet's service: what involves the user on GitHub, kept
 * and placed in sections, read afresh from GitHub in the background and
 * when asked; each item's detail; and what the user does to it as themselves.
 * The routes are plain HTTP (`Http.ts`), so none of this is in the protocol.
 */
import type { GitHubUnavailable } from "@upkeep/api/github/Schema";
import type {
  ActionResult,
  CommentRequest,
  HideRequest,
  MarkReadRequest,
  MergeRequest,
  OpenList,
  PullRequestChange,
  PullRequestDetailState,
  PullRequestItem,
  PullRequestList,
  PullRequestSettings,
  ReviewRequest,
} from "@upkeep/api/pull-requests";
import { Context, Effect, Schema, Stream } from "effect";
import type { ActionRefused } from "./actions.ts";
import type { NotReadable } from "./detail.ts";

/** An item that isn't on the sheet: closed, merged, or no longer involving the user. */
export class NotKept extends Schema.TaggedError<NotKept>()("NotKept", {
  url: Schema.String,
}) {
  override get message() {
    return `${this.url} isn't on the sheet`;
  }
}

export type ActionError = NotKept | ActionRefused | GitHubUnavailable;

export class PullRequests extends Context.Service<
  PullRequests,
  {
    /** The sheet as it's kept now, sorted by section. */
    readonly list: Effect.Effect<PullRequestList>;
    /** Everything open in the user's own account, read at most once a minute. */
    readonly open: Effect.Effect<OpenList, GitHubUnavailable>;
    /**
     * Collects again, unless it did within `refreshEveryMs` and `force` isn't
     * set, or is collecting now; answers the list either way.
     */
    readonly refresh: (input: {
      readonly force: boolean;
    }) => Effect.Effect<PullRequestList, GitHubUnavailable>;
    /**
     * A pull request's or issue's detail, on the sheet or not: from the cache
     * while a kept item is as it was, or for a minute for any other, unless
     * `fresh`.
     */
    readonly detail: (input: {
      readonly url: string;
      readonly fresh: boolean;
    }) => Effect.Effect<
      PullRequestDetailState,
      NotReadable | GitHubUnavailable
    >;
    readonly hide: (
      input: HideRequest,
    ) => Effect.Effect<PullRequestItem | null, NotKept>;
    readonly review: (
      input: ReviewRequest,
    ) => Effect.Effect<ActionResult, ActionError>;
    readonly merge: (
      input: MergeRequest,
    ) => Effect.Effect<ActionResult, ActionError>;
    readonly comment: (
      input: CommentRequest,
    ) => Effect.Effect<ActionResult, ActionError>;
    readonly markRead: (
      input: MarkReadRequest,
    ) => Effect.Effect<ActionResult, ActionError>;
    readonly settings: Effect.Effect<PullRequestSettings>;
    readonly setSettings: (
      input: PullRequestSettings,
    ) => Effect.Effect<PullRequestSettings>;
    /** Each change as it's kept, from when the stream is started. */
    readonly changes: Stream.Stream<PullRequestChange>;
  }
>()("@upkeep/server/pull-requests/PullRequests") {}
