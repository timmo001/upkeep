/**
 * What `deps`, `bump`, `sync` and `stalled-updates` need from the worker
 * around them, as one service so their logic stays testable on its own: the
 * run's log, a GitHub client for a repository and use (and the machine's own
 * login, for code search), how a GitHub failure maps to a step failure, a
 * step's config section, the repositories Upkeep follows and the parks the
 * server holds. The worker's registry provides it from W1's `RunLog`,
 * `GitHubAccess`, `WorkerConfig` and `Tracked` and the Runs service; tests
 * provide it over real git and a stand-in GitHub API (`testing.ts`).
 */
import type { GitHub, GitHubError } from "@timmo001/effect-gh";
import type { RepoSlug } from "@upkeep/api/ids";
import type { Park } from "@upkeep/api/runs/Schema";
import type { StepFailed } from "@upkeep/api/steps";
import { Context, type Effect, type Schema } from "effect";

export interface Interface {
  readonly log: {
    readonly info: (text: string) => Effect.Effect<void>;
    readonly warn: (text: string) => Effect.Effect<void>;
    readonly error: (text: string) => Effect.Effect<void>;
  };
  /** A client authenticated for `use` on `repo`. */
  readonly github: (input: {
    readonly repo: RepoSlug;
    readonly use: "read" | "ci" | "push" | "comment";
  }) => Effect.Effect<GitHub["Service"]>;
  /** The machine's own login, which code search needs. */
  readonly user: Effect.Effect<GitHub["Service"]>;
  /** Whether a `comment` on `repo` goes out as Upkeep's App, not the machine's login. */
  readonly appInstalled: (repo: RepoSlug) => Effect.Effect<boolean>;
  /** A rate limit or a 5xx is transient; anything else isn't. */
  readonly failure: (step: string, error: GitHubError) => StepFailed;
  /** A step's section of the worker's config, from its defaults when absent. */
  readonly section: <A>(
    key: string,
    schema: Schema.Decoder<A>,
  ) => Effect.Effect<A, StepFailed>;
  /** Every repository Upkeep follows; fails when there are none. */
  readonly tracked: Effect.Effect<ReadonlyArray<RepoSlug>, StepFailed>;
  /** The parks the server holds now. */
  readonly parks: Effect.Effect<ReadonlyArray<Park>>;
}

export class Host extends Context.Service<Host, Interface>()(
  "@upkeep/worker/steps/deps/Host",
) {}
