/**
 * `live:swap` of the commit that is already live does nothing and says so: no
 * build, no restart, the state and the log left as they were, unless `--force`.
 * A real repository and a swap state on a temporary home, so the machine's own
 * swap state is never touched.
 */
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// lib.ts reads HOME once when it loads, so it loads against a throwaway one
const realHome = process.env["HOME"];

process.env["HOME"] = mkdtempSync(join(tmpdir(), "upkeep-same-home-"));

const { encodeState } = await import("../../packages/api/src/swap.ts");
const { must, paths, readState } = await import("./lib.ts");
const { swap } = await import("./swap.ts");

process.env["HOME"] = realHome;

const repo = mkdtempSync(join(tmpdir(), "upkeep-same-"));

await must(["git", "-C", repo, "init", "-q", "-b", "main"]);
await must(
  [
    "git",
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "base",
  ],
  { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
);

const head = (await must(["git", "-C", repo, "rev-parse", "HEAD"])).trim();

const live = {
  commit: head,
  version: `0.0.0.r1.g${head.slice(0, 7)}-swap`,
  folder: `0.0.0.r1.g${head.slice(0, 7)}-swap`,
  protocol: 16,
  gitDir: join(repo, ".git"),
  swappedAt: "2026-12-20T09:26:13.938Z",
};

const options = {
  check: false,
  force: false,
  allowProtocol: false,
  dryRun: false,
};

const log = () =>
  existsSync(paths.log) ? readFileSync(paths.log, "utf8") : "";

test("swapping the commit that is already live builds and restarts nothing", async () => {
  mkdirSync(dirname(paths.state), { recursive: true });
  writeFileSync(paths.state, encodeState(live));

  const cwd = process.cwd();
  const logged = log();

  process.chdir(repo);

  try {
    await expect(swap(options)).resolves.toBeUndefined();
  } finally {
    process.chdir(cwd);
  }

  expect(readState()).toEqual(live);
  expect(log()).toBe(logged);
  expect(existsSync(join(repo, "dist"))).toBe(false);
  expect(existsSync(paths.binary(live.folder))).toBe(false);

  rmSync(paths.state);
});

test("--force swaps it again: it goes on to build, which this repository can't", async () => {
  mkdirSync(dirname(paths.state), { recursive: true });
  writeFileSync(paths.state, encodeState(live));

  const cwd = process.cwd();

  process.chdir(repo);

  try {
    await expect(swap({ ...options, force: true })).rejects.toThrow();
  } finally {
    process.chdir(cwd);
    rmSync(paths.state);
  }
});
