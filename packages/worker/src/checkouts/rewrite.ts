/**
 * Changing the messages of a worktree's own commits, as putting on or taking
 * off the run trailer does. Each commit is written again as it was (tree,
 * author and merge parents) with `git commit-tree`, never rebased: a rebase
 * over an agent's merge of the base branch replays every commit the merge
 * brought in, and stops on the conflicts the agent had resolved.
 */
import { Effect } from "effect";
import type * as Git from "./Git.ts";

/** Each rewritten commit's old id to its new one, shared by the worktrees of a stack. */
export type Moved = Map<string, string>;

/**
 * Write `shas`, the worktree's own commits oldest first in topological order,
 * with the messages `messageOf` gives, from the first that changes, and give
 * back what `head`, its HEAD before they were listed, was written as. Nothing
 * is moved: {@link move} does that. A parent in `moved` takes its new id and
 * any other stays as it is. Commits already in `moved` aren't written twice,
 * and those written here are added to it.
 */
export const rewrite = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  head: string,
  shas: ReadonlyArray<string>,
  messageOf: (message: string, sha: string) => string,
  moved: Moved,
  env: Readonly<Record<string, string>> = {},
) {
  // `commit-tree` signs only when told to
  const signed =
    (yield* git.attempt(["config", "--type=bool", "commit.gpgsign"], {
      cwd,
    })).stdout.trim() === "true";

  for (const sha of shas) {
    if (moved.has(sha)) continue;

    const [
      tree = "",
      parents = "",
      name = "",
      email = "",
      date = "",
      body = "",
    ] = (yield* git.run(
      [
        "log",
        "-1",
        "--no-show-signature",
        "--date=raw",
        "--format=%T%x00%P%x00%an%x00%ae%x00%ad%x00%B",
        sha,
      ],
      { cwd },
    )).split("\0");

    const before = parents.split(" ").filter((each) => each !== "");
    const onto = before.map((each) => moved.get(each) ?? each);
    // `log` ends what it prints with a newline of its own
    const old = body.replace(/\n$/, "");
    const message = messageOf(old, sha);

    if (message === old && onto.every((each, i) => each === before[i]))
      continue;

    // On stdin, as a long message doesn't fit in an argument
    const written = yield* git.run(
      [
        "commit-tree",
        tree,
        ...onto.flatMap((each) => ["-p", each]),
        ...(signed ? ["-S"] : []),
        "-F",
        "-",
      ],
      {
        cwd,
        stdin: message.endsWith("\n") ? message : `${message}\n`,
        env: {
          ...env,
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: email,
          GIT_AUTHOR_DATE: `@${date}`,
        },
      },
    );

    moved.set(sha, written.trim());
  }

  return moved.get(head) ?? head;
});

/**
 * Move HEAD from `from` to what it was written as, without touching the files
 * or the index. Fails when HEAD is no longer `from`.
 */
export const move = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  from: string,
  to: string,
) {
  if (from !== to)
    yield* git.run(
      ["update-ref", "-m", "upkeep: write commits again", "HEAD", to, from],
      { cwd },
    );
});
