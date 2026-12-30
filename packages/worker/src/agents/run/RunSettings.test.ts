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
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  FakeOpenCode,
  layerClient,
  layerPlatform,
  register,
} from "@upkeep/opencode-client/testing";
import { afterAll, expect, test } from "bun:test";
import { Effect, Exit, Layer } from "effect";
import * as Git from "../../checkouts/Git.ts";
import { above, isHeld, settingsNames } from "../../checkouts/settingsFiles.ts";
import { cover, covering as coveringClient, uncover } from "./RunSettings.ts";

process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";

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
  expect((await workerGit(folder, "clean", "-fdq")).exitCode).toBe(0);
  expect(held(folder)).toBe(true);
  git(folder, "add", "--all");
  git(folder, "commit", "--quiet", "--message=mine");

  expect(git(folder, "diff", "--name-only", base, "HEAD")).toBe("code.txt");
});

const workerGit = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.runPromise(
    Git.make.pipe(
      Effect.flatMap((runner) =>
        runner.attempt(args, {
          cwd,
          env: {
            GIT_AUTHOR_NAME: "T",
            GIT_AUTHOR_EMAIL: "t@nohost.invalid",
            GIT_COMMITTER_NAME: "T",
            GIT_COMMITTER_EMAIL: "t@nohost.invalid",
          },
        }),
      ),
      Effect.provide(BunServices.layer),
    ),
  );

test("the worker's git can't write a conflicted settings file over its placeholder", async () => {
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

  for (const args of [
    ["merge", "--no-edit", "theirs"],
    ["rebase", "theirs"],
  ]) {
    expect((await workerGit(folder, ...args)).exitCode).not.toBe(0);
    expect(held(folder)).toBe(true);
    await workerGit(folder, args[0] ?? "", "--abort");
    expect(status(folder)).toBe("");
  }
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

  write(scratch, "opencode.json", '{"a":1}\n');
  expect(Exit.isFailure(await covering(scratch))).toBe(true);
});

test("a run doesn't start under a folder with settings, which is named and left", async () => {
  const parent = join(root, "under");
  const folder = join(parent, "run");

  mkdirSync(folder, { recursive: true });
  expect(Exit.isSuccess(await covering(folder))).toBe(true);
  write(parent, ".opencode/mine.txt", "mine");

  const refused = await covering(folder);

  expect(JSON.stringify(refused)).toContain(join(parent, ".opencode"));
  expect(existsSync(join(parent, ".opencode/mine.txt"))).toBe(true);
  // What's in the home folder is no run's to write
  expect(above(folder, parent)).toBeUndefined();
});

test("uncovering leaves a folder that can be removed, and no one's files", async () => {
  const scratch = join(root, "removed");

  mkdirSync(scratch);
  await covering(scratch);
  expect(held(scratch)).toBe(true);
  await Effect.runPromise(uncover(scratch));
  expect(settingsNames.some((each) => existsSync(join(scratch, each)))).toBe(
    false,
  );

  const own = join(root, "own");

  write(own, "opencode.json", '{"a":1}\n');
  write(own, ".opencode/plugins/one.ts", "");
  chmodSync(join(own, ".opencode"), 0o755);
  await Effect.runPromise(uncover(own));
  expect(existsSync(join(own, ".opencode/plugins/one.ts"))).toBe(true);
  expect(existsSync(join(own, "opencode.json"))).toBe(true);
});

test("the worker's OpenCode covers a run's folder before a session is made, and starts none where it can't", async () => {
  const at = join(root, "client");
  const fake = new FakeOpenCode();
  const fresh = join(at, "fresh");
  const taken = join(at, "taken");
  const users = join(at, "users");

  register(at);
  mkdirSync(fresh, { recursive: true });
  write(taken, "opencode.json", '{"a":1}\n');
  write(users, "opencode.json", '{"a":1}\n');

  const make = (directory: string, metadata: { upkeep?: { run: string } }) =>
    Effect.runPromiseExit(
      OpenCode.pipe(
        Effect.flatMap((oc) =>
          oc.create({
            title: "t",
            directory,
            model: { providerID: "p", modelID: "m" },
            metadata,
          }),
        ),
        Effect.provide(
          coveringClient.pipe(
            Layer.provide(layerClient(fake)),
            Layer.provideMerge(layerPlatform(at)),
          ),
        ),
      ),
    );

  const run = { upkeep: { run: "run_1" } };

  expect(Exit.isSuccess(await make(fresh, run))).toBe(true);
  expect(held(fresh)).toBe(true);

  const refused = await make(taken, run);

  expect(JSON.stringify(refused)).toContain("project settings out of");
  expect(fake.sessions.size).toBe(1);

  expect(Exit.isSuccess(await make(users, {}))).toBe(true);
  expect(held(users)).toBe(false);

  // A builder resumed in a folder kept from before is covered at its next prompt
  await Effect.runPromise(uncover(fresh));
  expect(held(fresh)).toBe(false);

  const id = [...fake.sessions.keys()][0] ?? "";

  await Effect.runPromise(
    OpenCode.pipe(
      Effect.flatMap((oc) => oc.prompt(id, "again", [])),
      Effect.provide(
        coveringClient.pipe(
          Layer.provide(layerClient(fake)),
          Layer.provideMerge(layerPlatform(at)),
        ),
      ),
    ),
  );
  expect(held(fresh)).toBe(true);
});
