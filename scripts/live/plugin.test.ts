/**
 * What a swap does to the live checkout the OpenCode plugin loads from, in a
 * real git repository with a remote: a commit that is on origin/main
 * fast-forwards a clean `main` and rebuilds the plugin part (with a stand-in
 * `mise`), and a branch build's commit, which isn't, leaves `main` exactly
 * where it was and says the plugin stays at the checkout's commit.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// lib.ts reads HOME once when it loads and may be loaded first by this file, so
// it loads against a throwaway one, never the machine's live swap state
const realHome = process.env["HOME"];

process.env["HOME"] = mkdtempSync(join(tmpdir(), "upkeep-plugin-home-"));

const { syncPlugin } = await import("./plugin.ts");

process.env["HOME"] = realHome;

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const ran = Bun.spawnSync(
    [
      "git",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      cwd,
      ...args,
    ],
    {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    },
  );

  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);

  return ran.stdout.toString().trim();
};

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "upkeep-plugin-"));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const stubs = join(root, "stubs");

  mkdirSync(checkout);
  mkdirSync(stubs);
  writeFileSync(join(stubs, "mise"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env["PATH"] = `${stubs}:${process.env["PATH"]}`;

  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "remote", "add", "origin", origin);
  git(checkout, "commit", "-q", "--allow-empty", "-m", "base");
  git(checkout, "push", "-q", "origin", "main");

  return { root, checkout };
};

test("a commit on origin/main fast-forwards the clean main checkout", async () => {
  const { checkout } = setup();

  git(checkout, "commit", "-q", "--allow-empty", "-m", "next");
  git(checkout, "push", "-q", "origin", "main");

  const next = git(checkout, "rev-parse", "HEAD");

  git(checkout, "reset", "-q", "--hard", "HEAD~1");

  const note = await syncPlugin(`${checkout}/.git`, next);

  expect(git(checkout, "rev-parse", "HEAD")).toBe(next);
  expect(note).toContain("fast-forwarded");
});

test("a branch build's commit leaves main where it was, and the note says the plugin stays", async () => {
  const { root, checkout } = setup();
  const worktree = join(root, "worktree");
  const base = git(checkout, "rev-parse", "HEAD");

  git(checkout, "worktree", "add", "-q", "-b", "feature", worktree);
  git(worktree, "commit", "-q", "--allow-empty", "-m", "unpushed");

  const note = await syncPlugin(
    `${checkout}/.git`,
    git(worktree, "rev-parse", "HEAD"),
  );

  expect(git(checkout, "rev-parse", "HEAD")).toBe(base);
  expect(git(checkout, "branch", "--show-current")).toBe("main");
  expect(note).toContain("isn't on origin/main");
  expect(note).toContain("stays at the checkout's commit");
});
