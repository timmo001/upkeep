/**
 * Which GitHub repository a session's folder is a checkout of, from git's
 * `origin`, with no network: what Upkeep places a session nothing else owns by.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the plugin imports nothing from Upkeep, so it spawns git with plain Bun */
import { Effect } from "effect";

const https =
  /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

const scp = /^(?:[^@/\s]+@)?github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/** `owner/name` of a GitHub remote URL, or nothing for any other host. */
export const repoOfRemote = (url: string): string | undefined => {
  const trimmed = url.trim();
  const found = https.exec(trimmed) ?? scp.exec(trimmed);

  return found === null || found[1] === undefined || found[2] === undefined
    ? undefined
    : `${found[1]}/${found[2]}`;
};

/** The folder's repository; nothing outside a checkout, or without git. */
export const originRepo = (directory: string) =>
  Effect.tryPromise(async () => {
    const child = Bun.spawn(
      ["git", "-C", directory, "remote", "get-url", "origin"],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
    );

    const [url, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);

    return exitCode === 0 ? repoOfRemote(url) : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
