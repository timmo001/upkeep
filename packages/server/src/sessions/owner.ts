/**
 * Who a session belongs to, decided without I/O from what the caller asked
 * for and what the neighbours said about it. The chain: the parent session's
 * owner, else the work's owner, else the run's coordinator, else the named
 * coordinator, else that of the coordinator's session that asked, else the
 * coordinator whose remit claims the folder's repository, else General flagged
 * as unowned. There is no "newest coordinator" path, and nothing is guessed: a
 * given parent, work, run or coordinator that doesn't resolve is refused.
 * `start` and `link` look the facts up, then ask this.
 */
import { CoordinatorId } from "@upkeep/api/ids";
import type { RepoSlug, RunId, SessionId, WorkId } from "@upkeep/api/ids";
import type { LinkFailed, Owner, Role } from "@upkeep/api/sessions/Schema";
import { Result } from "effect";

export const general = CoordinatorId.make("general");

export interface OwnerRequest {
  readonly role: Role;
  readonly parent?: SessionId | undefined;
  readonly work?: WorkId | undefined;
  readonly run?: RunId | undefined;
  readonly coordinator?: CoordinatorId | undefined;
  /** The session that asked for this one. */
  readonly by?: SessionId | undefined;
  /** The repository the session's folder is a checkout of. */
  readonly repo?: RepoSlug | undefined;
}

/** What the lookups found, for the things the request named. A missing field means it wasn't found. */
export interface OwnerFacts {
  /** The parent session's owner. */
  readonly parent?: Owner | undefined;
  /** The coordinator that owns the given work. */
  readonly work?: CoordinatorId | undefined;
  /** The coordinator the given run belongs to. */
  readonly run?: CoordinatorId | undefined;
  /** Whether the named coordinator exists and isn't retired. */
  readonly coordinatorActive?: boolean | undefined;
  /** The coordinator whose own session asked. */
  readonly by?: CoordinatorId | undefined;
  /** The coordinator whose remit claims the repository. */
  readonly repo?: CoordinatorId | undefined;
}

export type Refusal = LinkFailed["reason"];

const owned = (
  coordinator: CoordinatorId,
  extra: {
    readonly work?: WorkId | undefined;
    readonly parent?: SessionId | undefined;
    readonly run?: RunId | undefined;
  },
): Owner => ({
  coordinator,
  ...(extra.work !== undefined && { work: extra.work }),
  ...(extra.parent !== undefined && { parent: extra.parent }),
  ...(extra.run !== undefined && { run: extra.run }),
});

export const chooseOwner = (
  request: OwnerRequest,
  facts: OwnerFacts,
): Result.Result<Owner, Refusal> => {
  const { parent, work, run, coordinator } = request;

  if (parent !== undefined) {
    if (facts.parent === undefined) return Result.fail("parent-unknown");

    if (work !== undefined) {
      if (facts.work === undefined) return Result.fail("work-unknown");

      if (facts.work !== facts.parent.coordinator)
        return Result.fail("conflict");
    }

    return Result.succeed(
      owned(facts.parent.coordinator, {
        work: work ?? facts.parent.work,
        parent,
        run,
      }),
    );
  }

  if (work !== undefined) {
    if (facts.work === undefined) return Result.fail("work-unknown");

    return Result.succeed(owned(facts.work, { work, run }));
  }

  if (run !== undefined) {
    if (facts.run === undefined) return Result.fail("run-unknown");

    return Result.succeed(owned(facts.run, { run }));
  }

  if (coordinator !== undefined) {
    if (facts.coordinatorActive !== true)
      return Result.fail("coordinator-unknown");

    return Result.succeed(owned(coordinator, {}));
  }

  if (facts.by !== undefined) return Result.succeed(owned(facts.by, {}));

  if (facts.repo !== undefined) return Result.succeed(owned(facts.repo, {}));

  return Result.succeed({ coordinator: general, flagged: "unowned" });
};
