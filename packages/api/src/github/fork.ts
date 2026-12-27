/**
 * Which forks Upkeep may push to: only one the user owns and can push to,
 * whatever else GitHub would allow, such as a maintainer's edit on someone
 * else's. The server asks as it takes a pull request on and the worker before
 * each fix, both with the user's own login, so `viewer` and its permission are
 * the user's and never the App's.
 */
import { Result, Schema } from "effect";
import { RepoSlug } from "../ids.ts";

export const forkQuery = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      isCrossRepository
      headRepository { nameWithOwner isArchived owner { login } viewerPermission }
    }
  }
}`;

const Head = Schema.Struct({
  nameWithOwner: Schema.String,
  isArchived: Schema.Boolean,
  owner: Schema.Struct({ login: Schema.String }),
  viewerPermission: Schema.NullOr(Schema.String),
});

export const ForkData = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          isCrossRepository: Schema.Boolean,
          headRepository: Schema.NullOr(Head),
        }),
      ),
    }),
  ),
});

const canPush = new Set(["ADMIN", "MAINTAIN", "WRITE"]);

const isRepo = Schema.is(RepoSlug);

/** The fork a pull request's branch is on, when `user` may be pushed to there, else why not. */
export const forkTarget = (
  head: typeof Head.Type | null,
  user: string,
): Result.Result<RepoSlug, string> => {
  if (head === null) return Result.fail("its fork has been deleted");

  const { nameWithOwner } = head;

  if (head.owner.login.toLowerCase() !== user.toLowerCase())
    return Result.fail(
      `its branch is on ${nameWithOwner}, which isn't your fork`,
    );

  if (head.isArchived) return Result.fail(`${nameWithOwner} is archived`);

  if (!canPush.has(head.viewerPermission ?? "") || !isRepo(nameWithOwner))
    return Result.fail(`you can't push to ${nameWithOwner}`);

  return Result.succeed(nameWithOwner);
};
