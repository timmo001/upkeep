/**
 * Pure: the GitHub repository a git remote URL names, as `owner/name`, or
 * nothing for any other host. A checkout of a repository that isn't on GitHub
 * moves as a plain folder, found again where it sits.
 */

const https =
  /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

const scp = /^(?:[^@/\s]+@)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

export const repoOfRemote = (url: string): string | undefined => {
  const trimmed = url.trim();
  const found = https.exec(trimmed) ?? scp.exec(trimmed);

  return found === null || found[1] === undefined || found[2] === undefined
    ? undefined
    : `${found[1]}/${found[2]}`;
};
