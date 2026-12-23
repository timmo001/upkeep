/**
 * The right column's server side: a coordinator's recent commits, marked
 * against the builds that run, and the catch-up since its user last pressed
 * Caught up. The routes are plain HTTP (`Http.ts`), so none of this is in the
 * protocol.
 */
import type {
  CoordinatorNotFound,
  CoordinatorRef,
} from "@upkeep/api/coordinators/Schema";
import type { GitHubUnavailable } from "@upkeep/api/github/Schema";
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type {
  CatchUp,
  CommitCompare,
  CommitDetail,
  CommitList,
} from "@upkeep/api/sidebar";
import { Context, type Effect } from "effect";
import type { CommitNotFound, CompareNotFound } from "./commit-detail.ts";
import type { Cursor } from "./commits.ts";

/** Which commits to list: those of the repositories of `coordinator` (every active coordinator's when it's missing), narrowed to `repo` and to those made after `since`, the `limit` after the cursor. */
export interface CommitsQuery {
  readonly coordinator?: CoordinatorId;
  readonly repo?: RepoSlug;
  readonly since?: number;
  readonly before?: Cursor;
  readonly limit?: number;
}

export class Sidebar extends Context.Service<
  Sidebar,
  {
    /** The newest commits on the default branch of the repositories asked for, from a cache that a push webhook empties; older pages are read from GitHub as they are asked for. */
    readonly commits: (
      input: CommitsQuery,
    ) => Effect.Effect<CommitList, CoordinatorNotFound | GitHubUnavailable>;
    /** One commit with its diff, read from GitHub once and kept, marked against the builds as they stand. */
    readonly commit: (input: {
      readonly repo: RepoSlug;
      readonly sha: string;
    }) => Effect.Effect<CommitDetail, CommitNotFound | GitHubUnavailable>;
    /** What `head` changes over `base`, kept between two full shas and for a minute otherwise. */
    readonly compare: (input: {
      readonly repo: RepoSlug;
      readonly base: string;
      readonly head: string;
    }) => Effect.Effect<CommitCompare, CompareNotFound | GitHubUnavailable>;
    /** What has changed for the coordinator since the user last caught up. */
    readonly catchUp: (
      input: CoordinatorRef,
    ) => Effect.Effect<CatchUp, CoordinatorNotFound>;
    /** Moves the point they have caught up to to now, and answers the catch-up from there. */
    readonly markSeen: (
      input: CoordinatorRef,
    ) => Effect.Effect<CatchUp, CoordinatorNotFound>;
  }
>()("@upkeep/server/sidebar/Sidebar") {}
