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

/** Whether a commit, as `cat-file` prints it, has a signature in its header. */
const isSigned = (commit: string) =>
  /^gpgsig(?:-sha256)? /m.test(commit.slice(0, commit.indexOf("\n\n")));

/**
 * Write `shas`, the worktree's own commits oldest first in topological order,
 * with the messages `messageOf` gives, from the first that changes, and give
 * back what `head`, its HEAD before they were listed, was written as. Nothing
 * is moved: {@link move} does that. A parent in `moved` takes its new id and
 * any other stays as it is. Commits already in `moved` aren't written twice,
 * and those written here are added to it.
 *
 * Where commits are signed here, one of `sign` with no signature counts as
 * changed: an agent's run has no key, so this is where its commits are signed.
 * Any other keeps its id unless its message or parents change. A commit whose
 * message stays keeps its committer and that date too.
 */
export const rewrite = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  head: string,
  shas: ReadonlyArray<string>,
  sign: ReadonlySet<string>,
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
      committer = "",
      committerEmail = "",
      committed = "",
      body = "",
    ] = (yield* git.run(
      [
        "log",
        "-1",
        "--no-show-signature",
        "--date=raw",
        "--format=%T%x00%P%x00%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd%x00%B",
        sha,
      ],
      { cwd },
    )).split("\0");

    const before = parents.split(" ").filter((each) => each !== "");
    const onto = before.map((each) => moved.get(each) ?? each);
    // `log` ends what it prints with a newline of its own
    const old = body.replace(/\n$/, "");
    const message = messageOf(old, sha);

    const unsigned =
      signed &&
      sign.has(sha) &&
      !isSigned(yield* git.run(["cat-file", "commit", sha], { cwd }));

    if (
      !unsigned &&
      message === old &&
      onto.every((each, i) => each === before[i])
    )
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
          ...(message === old && {
            GIT_COMMITTER_NAME: committer,
            GIT_COMMITTER_EMAIL: committerEmail,
            GIT_COMMITTER_DATE: `@${committed}`,
          }),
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
