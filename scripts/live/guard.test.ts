/**
 * `live:swap` doesn't replace a live swap that nothing else has: one whose
 * commit is neither on origin/main (after a fetch) nor in the build's own
 * history is refused, naming it, unless `--force`. Real git repositories in a
 * temporary folder, an origin and two clones, as the swap sees them.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// lib.ts reads HOME once when it loads, so it loads against a throwaway one
const realHome = process.env["HOME"];

process.env["HOME"] = mkdtempSync(join(tmpdir(), "upkeep-guard-home-"));

const { guardLiveSwap, must } = await import("./lib.ts");

process.env["HOME"] = realHome;

const folder = mkdtempSync(join(tmpdir(), "upkeep-guard-"));
const git = async (dir: string, ...args: ReadonlyArray<string>) =>
  (
    await must(
      [
        "git",
        "-C",
        dir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
    )
  ).trim();

const commitIn = async (dir: string, name: string) => {
  writeFileSync(join(dir, name), name);
  await git(dir, "add", name);
  await git(dir, "commit", "-m", name);

  return git(dir, "rev-parse", "HEAD");
};

const origin = join(folder, "origin.git");
const mine = join(folder, "mine");
const theirs = join(folder, "theirs");

await must(["git", "init", "--bare", "-b", "main", origin]);
await must(["git", "clone", origin, mine]);
await commitIn(mine, "base");
await git(mine, "push", "origin", "HEAD:main");
await must(["git", "clone", origin, theirs]);

const live = (commit: string) => ({
  commit,
  version: `0.0.0.r1.g${commit.slice(0, 7)}-swap`,
  folder: `0.0.0.r1.g${commit.slice(0, 7)}-swap`,
  protocol: 16,
  gitDir: join(theirs, ".git"),
  swappedAt: "2026-12-20T08:12:53.821Z",
});

// A build someone else swapped from their own checkout and hasn't pushed
const unpublished = await commitIn(theirs, "unpublished");
// What this branch would swap: the base and one commit of its own
const own = await commitIn(mine, "own");

test("a live swap that is neither on origin/main nor in this build is refused, naming it and what to do", async () => {
  const refused = guardLiveSwap(mine, own, live(unpublished), false);

  await expect(refused).rejects.toThrow(unpublished.slice(0, 7));
  await expect(refused).rejects.toThrow("rebase onto origin/main");
  await expect(refused).rejects.toThrow("--force");
});

test("nothing live, or --force, is never refused", async () => {
  await guardLiveSwap(mine, own, undefined, false);
  await guardLiveSwap(mine, own, live(unpublished), true);
});

test("the live swap being this very commit, or in this build's history, is allowed", async () => {
  await guardLiveSwap(mine, own, live(own), false);
  await guardLiveSwap(
    mine,
    own,
    live(await git(mine, "rev-parse", "HEAD~1")),
    false,
  );
});

test("a live swap that has landed on origin/main since this clone last fetched is allowed, once fetched", async () => {
  await git(theirs, "push", "origin", "HEAD:main");

  await guardLiveSwap(mine, own, live(unpublished), false);
});
