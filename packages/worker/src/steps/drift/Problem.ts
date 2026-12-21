/**
 * What can go wrong for one repository in a drift run, and what becomes of
 * it. A problem that belongs to the repository (its file doesn't decode, a
 * tool it names has no releases, an update command exits non-zero) is a
 * `RepoProblem`, which parks that repository and lets the rest carry on. A
 * failure that will pass (a rate limit, a lost connection, a push that lost
 * a race) is a transient `StepFailed`, which the executor retries; nothing is
 * parked for it. A push refused only because the branch moved (`branchMoved`)
 * isn't a failure of the push: the agent step looks at the branch again before
 * it decides anything.
 */
import { StepFailed } from "@upkeep/api/steps";
import { Predicate, Schema } from "effect";
import type {
  ForeignCommit,
  InstallFailed,
  InvalidInput,
  PushRejected,
} from "../../checkouts/Checkouts.ts";
import type { GitFailed } from "../../checkouts/Git.ts";

export class RepoProblem extends Schema.TaggedError<RepoProblem>()(
  "RepoProblem",
  { message: Schema.String },
) {}

export const failure = (message: string, transient: boolean) =>
  new StepFailed({ step: "drift", message, transient });

/** Git saying a repository, branch or file isn't there, which a retry won't change. */
const missing =
  /not found|does not exist|does not appear to be a git repository|couldn't find remote ref|no such (file|ref)|not a valid object name|unknown revision|bad revision|ambiguous argument/i;

/**
 * A git failure as a problem with the repository when it says something
 * isn't there, else as one that will pass.
 */
export const ofGit = (error: GitFailed) =>
  missing.test(error.message)
    ? new RepoProblem({ message: error.message })
    : failure(error.message, true);

/**
 * A push the remote refused because its lease no longer held (`stale info`):
 * the branch moved since it was read. The branch and the push aren't wrong,
 * the run's view of the branch is stale (another run pushed it, or someone did
 * by hand), so the run looks again and decides (`agents/run/Moved.ts`) rather
 * than failing. Any other refusal stays what `ofCheckouts` makes of it,
 * including a remote's own `[remote rejected] (non-fast-forward)`, which a
 * fresh lease doesn't cure.
 */
export const branchMoved = (
  error: PushRejected,
): error is PushRejected & { readonly reason: "moved" } =>
  error.reason === "moved" && /stale info/i.test(error.message);

/** What Checkouts can fail with, as the repository's problem or the step's. */
export const ofCheckouts = (
  error:
    GitFailed | InvalidInput | InstallFailed | ForeignCommit | PushRejected,
) => {
  if (Predicate.isTagged(error, "GitFailed")) return ofGit(error);

  if (Predicate.isTagged(error, "InstallFailed"))
    return new RepoProblem({
      message: `${error.command} failed: ${error.message}`,
    });

  if (Predicate.isTagged(error, "PushRejected"))
    return error.reason === "protected" || error.reason === "denied"
      ? new RepoProblem({
          message: `${error.branch} refused the push: ${error.message}`,
        })
      : failure(
          `${error.repo} ${error.branch} moved, or the push failed: ${error.message}`,
          true,
        );

  if (Predicate.isTagged(error, "ForeignCommit"))
    return failure(
      `${error.repo} has a commit from another run, ${error.run}`,
      false,
    );

  return new RepoProblem({ message: error.message });
};
