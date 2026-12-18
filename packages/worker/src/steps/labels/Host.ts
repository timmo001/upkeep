/**
 * What the `labels` step needs from the worker around it, as one service so
 * the step's logic stays testable on its own: the run's log, a GitHub client
 * for a repository and use, the step's config section, a checkout of the
 * manifest's repository and how a GitHub failure maps to a step failure. The
 * worker's registry provides it from W1's `RunLog`, `GitHubAccess` and
 * `WorkerConfig` and W4's `Checkouts`; tests provide it over real git and a
 * stand-in GitHub API (`testing.ts`).
 */
import type { RepoSlug } from "@upkeep/api/ids";
import type { StepFailed } from "@upkeep/api/steps";
import type { GitHub, GitHubError } from "@timmo001/effect-gh";
import { Context, type Effect, type Scope } from "effect";
import type { LabelsConfig } from "./config.ts";

export interface Interface {
  readonly log: {
    readonly info: (text: string) => Effect.Effect<void>;
    readonly warn: (text: string) => Effect.Effect<void>;
    readonly error: (text: string) => Effect.Effect<void>;
  };
  /** A client authenticated for `use`: `read`, or `labels` for writes. */
  readonly github: (input: {
    readonly repo: RepoSlug;
    readonly use: "read" | "labels";
  }) => Effect.Effect<GitHub["Service"], StepFailed>;
  /** A rate limit or a 5xx is transient; anything else isn't. */
  readonly failure: (error: GitHubError) => StepFailed;
  readonly config: Effect.Effect<LabelsConfig>;
  /** A worktree of `repo` at its default branch, removed when the scope closes. */
  readonly checkout: (input: {
    readonly repo: RepoSlug;
    readonly name: string;
  }) => Effect.Effect<{ readonly path: string }, StepFailed, Scope.Scope>;
}

export class Host extends Context.Service<Host, Interface>()(
  "@upkeep/worker/steps/labels/Host",
) {}
