/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { afterAll, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { cover, isHeld, settingsNames, uncover } from "./RunSettings.ts";

const root = mkdtempSync(join(tmpdir(), "upkeep-run-settings-"));

afterAll(() => {
  Bun.spawnSync(["chmod", "-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
});

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@nohost.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@nohost.invalid",
};

const tried = (cwd: string, ...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd, env });

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const done = tried(cwd, ...args);

  if (done.exitCode !== 0) throw new Error(done.stderr.toString());

  return done.stdout.toString().trim();
};

const write = (folder: string, file: string, content: string) => {
  mkdirSync(dirname(join(folder, file)), { recursive: true });
  writeFileSync(join(folder, file), content);
};

const covering = (directory: string) =>
  Effect.runPromiseExit(
    cover(directory).pipe(Effect.provide(BunServices.layer)),
  );

/** A worktree of a bare mirror, with a branch `theirs` that changes and adds settings. */
const made = (name: string) => {
  const origin = join(root, name, "origin");
  const mirror = join(root, name, "mirror.git");
  const folder = join(root, name, "work");

  mkdirSync(origin, { recursive: true });
  git(origin, "init", "--quiet", "--initial-branch=main");
  write(origin, "opencode.json", '{"a":1}\n');
  write(origin, ".opencode/plugins/one.ts", "// one\n");
  write(origin, "code.txt", "one\n");
  git(origin, "add", "--all");
  git(origin, "commit", "--quiet", "--message=base");
  git(origin, "switch", "--quiet", "--create", "theirs");
  write(origin, "opencode.json", '{"a":2}\n');
  write(origin, "opencode.jsonc", "{}\n");
  write(origin, ".opencode/plugins/two.ts", "// two\n");
  git(origin, "add", "--all");
  git(origin, "commit", "--quiet", "--message=theirs");
  git(root, "clone", "--quiet", "--bare", origin, mirror);
  git(mirror, "worktree", "add", "--quiet", "--detach", folder, "main");

  return { mirror, folder };
};

const held = (folder: string) =>
  settingsNames.every((each) => isHeld(join(folder, each)));

const status = (folder: string) =>
  git(folder, "status", "--porcelain", "--untracked-files=all");

test("a covered worktree stays covered through git, and commits none of it", async () => {
  const { folder, mirror } = made("through-git");

  expect(Exit.isSuccess(await covering(folder))).toBe(true);
  expect(held(folder)).toBe(true);
  expect(status(folder)).toBe("");
  expect(git(folder, "show", "HEAD:opencode.json")).toBe('{"a":1}');
  expect(git(mirror, "rev-parse", "--is-bare-repository")).toBe("true");

  const base = git(folder, "rev-parse", "HEAD");

  for (const args of [
    ["merge", "--quiet", "--no-edit", "theirs"],
    ["reset", "--quiet", "--hard", base],
    ["checkout", "--quiet", "--force", "--detach", "theirs"],
    ["clean", "-fdxq"],
    ["reset", "--quiet", "--hard", base],
  ]) {
    tried(folder, ...args);
    expect(held(folder)).toBe(true);
    expect(status(folder)).toBe("");
  }

  write(folder, "code.txt", "two\n");
  git(folder, "add", "--all");
  git(folder, "commit", "--quiet", "--message=mine");

  expect(git(folder, "diff", "--name-only", base, "HEAD")).toBe("code.txt");
});

test("git can't write a conflicted settings file over its placeholder", async () => {
  const { folder } = made("conflict");

  await covering(folder);

  const blob = Bun.spawnSync(["git", "hash-object", "-w", "--stdin"], {
    cwd: folder,
    env,
    stdin: Buffer.from('{"a":3}\n'),
  })
    .stdout.toString()
    .trim();

  git(folder, "update-index", "--cacheinfo", `100644,${blob},opencode.json`);
  git(folder, "update-index", "--skip-worktree", "opencode.json");
  git(folder, "commit", "--quiet", "--message=ours");

  expect(tried(folder, "merge", "--no-edit", "theirs").exitCode).not.toBe(0);
  expect(held(folder)).toBe(true);
  expect(tried(folder, "rebase", "theirs").exitCode).not.toBe(0);
  expect(held(folder)).toBe(true);
});

test("a kept folder with what a tool left in it is covered", async () => {
  const { folder } = made("kept");

  write(folder, ".git-ignored", "");
  write(folder, ".opencode/.gitignore", "node_modules\n.gitignore\n");
  write(folder, ".opencode/node_modules/left.js", "");

  expect(Exit.isSuccess(await covering(folder))).toBe(true);
  expect(held(folder)).toBe(true);
});

test("a folder that can't be covered is refused and left as it is", async () => {
  const changed = made("changed").folder;

  write(changed, "opencode.json", '{"mine":true}\n');
  expect(Exit.isFailure(await covering(changed))).toBe(true);
  expect(await Bun.file(join(changed, "opencode.json")).text()).toBe(
    '{"mine":true}\n',
  );

  const added = made("added").folder;

  symlinkSync("code.txt", join(added, "opencode.jsonc"));
  expect(Exit.isFailure(await covering(added))).toBe(true);

  const scratch = join(root, "scratch");

  write(scratch, "opencode.json", "{}\n");
  expect(Exit.isFailure(await covering(scratch))).toBe(true);
});

test("uncovering leaves a folder that can be removed, and no one's files", async () => {
  const scratch = join(root, "removed");

  mkdirSync(scratch);
  await covering(scratch);
  expect(held(scratch)).toBe(true);
  await Effect.runPromise(uncover(scratch));
  expect(
    settingsNames.some((each) => existsSync(join(scratch, each))),
  ).toBe(false);

  const own = join(root, "own");

  write(own, "opencode.json", "{}\n");
  write(own, ".opencode/plugins/one.ts", "");
  chmodSync(join(own, ".opencode"), 0o755);
  await Effect.runPromise(uncover(own));
  expect(existsSync(join(own, ".opencode/plugins/one.ts"))).toBe(true);
  expect(existsSync(join(own, "opencode.json"))).toBe(true);
});
