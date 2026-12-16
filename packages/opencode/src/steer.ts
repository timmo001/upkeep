/**
 * Shell commands that would only ask the person, because a proper route
 * exists: the denial tells the agent which, so it retries instead of waiting
 * on a prompt. Only a request that would otherwise ask is steered, so a rule
 * that allows the command still wins.
 */

const steers: ReadonlyArray<{ pattern: RegExp; message: string }> = [
  {
    pattern: /^timeout\s/,
    message:
      "Don't wrap commands in `timeout`. Use the shell tool's `timeout` parameter (milliseconds; a foreground command that outlasts it moves to the background) or `background: true`, or run `dot run --timeout 30s -- <command>` to kill the whole process group at a deadline.",
  },
  {
    pattern: /^git(\s+-C\s+\S+)?\s+(commit|ci)(\s|$)/,
    message:
      "Don't run `git commit`. Commit with the `dot_git_commit` tool (`dot git commit`), following the dot-git-commit skill, only when the user has asked for a commit.",
  },
];

/** What to tell the agent about a command that has a better route, or none. */
export const messageFor = (
  action: string,
  resources: ReadonlyArray<string>,
): string | undefined => {
  if (action !== "shell") return undefined;

  for (const resource of resources) {
    const command = resource.trim();

    const found = steers.find(({ pattern }) => pattern.test(command));

    if (found !== undefined) return found.message;
  }

  return undefined;
};
