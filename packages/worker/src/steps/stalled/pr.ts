/**
 * Which update pull requests `stalled-updates` takes over: how a pull
 * request's CI on its head commit went, and why one is left to its updater.
 * Pure, so each rule is property-tested. Lifted from `pre-rebuild`.
 */
import { Schema } from "effect";

/** The updaters whose pull requests are taken over, by search author. */
export const updaters = ["app/renovate", "app/dependabot"] as const;

export const PullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  draft: Schema.Boolean,
  mergeable: Schema.NullOr(Schema.Boolean),
  user: Schema.Struct({ login: Schema.String }),
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({
      full_name: Schema.String,
      default_branch: Schema.String,
      archived: Schema.Boolean,
      fork: Schema.Boolean,
    }),
  }),
});

export type PullRequest = typeof PullRequest.Type;

/** The updater's name for logs and comments, such as `renovate`. */
export const updaterOf = (pr: PullRequest) =>
  pr.user.login.replace(/\[bot\]$/, "");

const passed = new Set(["success", "skipped", "neutral"]);

/** How a pull request's CI on its head commit went. */
export type Checks = "failed" | "passed" | "pending" | "none";

export const checksOf = (
  runs: ReadonlyArray<{
    readonly status: string;
    readonly conclusion: string | null;
  }>,
): Checks => {
  if (runs.length === 0) return "none";

  if (runs.some((item) => item.status !== "completed")) return "pending";

  return runs.every((item) => passed.has(item.conclusion ?? ""))
    ? "passed"
    : "failed";
};

/**
 * Why a pull request is left to its updater, or `undefined` when Upkeep
 * should take it over: an open update into the default branch, whose checks
 * have all finished and some failed.
 */
export const leftBecause = (pr: PullRequest, checks: Checks) => {
  if (pr.title === "Configure Renovate" || pr.head.ref.endsWith("/configure"))
    return "the updater's onboarding";

  if (pr.title.endsWith(" - abandoned")) return "abandoned by its updater";

  if (pr.head.repo?.full_name !== pr.base.repo.full_name) return "from a fork";

  if (pr.base.ref !== pr.base.repo.default_branch)
    return `into ${pr.base.ref}, not the default branch`;

  if (pr.base.repo.archived) return "archived";

  if (pr.base.repo.fork) return "a fork";

  if (pr.draft) return "a draft";

  if (pr.mergeable === false)
    return `it conflicts with ${pr.base.ref}, so its updater rebases it`;

  switch (checks) {
    case "failed":
      return undefined;
    case "passed":
      return "its checks pass";
    case "pending":
      return "its checks are still running";
    case "none":
      return "no checks ran";
  }
};
