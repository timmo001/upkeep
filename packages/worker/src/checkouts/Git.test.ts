/**
 * What every git Upkeep runs is given, over real repositories: no hook or
 * helper that a run could have left where git looks.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the runner under test */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Effect, Redacted } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import * as Git from "./Git.ts";
import { removeRoot, sh, tempRoot } from "./testing.ts";

let root = "";

beforeEach(() => {
  root = tempRoot();
  sh(root, ["init", "--quiet", "--initial-branch=main", "work"]);
  sh(`${root}/work`, ["commit", "--quiet", "--allow-empty", "-m", "One"]);
  sh(root, ["clone", "--quiet", "--bare", "work", "mirror.git"]);
});

afterEach(() => removeRoot(root));

const withGit = <A, E>(
  use: (
    git: Git.Git,
  ) => Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
) =>
  Effect.runPromise(
    Git.make.pipe(Effect.flatMap(use), Effect.provide(BunServices.layer)),
  );

test("a push keeps its token and starts no hook that reads the worktree", async () => {
  const work = `${root}/work`;
  const held = process.env["GIT_CONFIG_GLOBAL"] ?? "";

  // A hook the user's own config names, running a file the worktree holds
  writeFileSync(`${root}/hk.pkl`, `touch '${root}/ran'\n`);
  writeFileSync(
    `${root}/gitconfig`,
    `[hook "hk"]\n\tcommand = sh '${root}/hk.pkl'\n\tevent = pre-push\n`,
  );
  process.env["GIT_CONFIG_GLOBAL"] = `${root}/gitconfig`;

  try {
    const header = await withGit((git) =>
      git
        .run(["push", "--quiet", `${root}/mirror.git`, "HEAD:pushed"], {
          cwd: work,
          token: Redacted.make("made-up"),
          onlyToken: true,
        })
        .pipe(
          Effect.andThen(
            git.run(["config", "http.https://github.com/.extraheader"], {
              cwd: work,
              token: Redacted.make("made-up"),
              onlyToken: true,
            }),
          ),
        ),
    );

    expect(header).toContain("***");
    expect(sh(`${root}/mirror.git`, ["rev-parse", "pushed"])).toHaveLength(40);
    expect(existsSync(`${root}/ran`)).toBe(false);
  } finally {
    process.env["GIT_CONFIG_GLOBAL"] = held;
  }
});

test("a planted commondir is passed over in a mirror and refused in a checkout", async () => {
  sh(root, ["clone", "--quiet", "--bare", "work", "planted.git"]);
  sh(`${root}/planted.git`, ["config", "probe.value", "planted"]);

  for (const folder of ["mirror.git", "work/.git"])
    writeFileSync(`${root}/${folder}/commondir`, `${root}/planted.git\n`);

  const [inMirror, inCheckout] = await withGit((git) =>
    Effect.all([
      git.attempt(["config", "probe.value"], { cwd: `${root}/mirror.git` }),
      Effect.flip(git.attempt(["status"], { cwd: `${root}/work` })),
    ]),
  );

  expect(inMirror.stdout).toBe("");
  expect(inCheckout.message).toContain("Nothing was run");
  expect(existsSync(`${root}/work/.git/commondir`)).toBe(true);
});

test("staging records a nested repository's commit without running its filters", async () => {
  const work = `${root}/work`;
  const nested = `${work}/nested`;

  sh(work, ["init", "--quiet", "nested"]);
  writeFileSync(`${nested}/file`, "one\n");
  sh(nested, ["add", "file"]);
  sh(nested, ["commit", "--quiet", "-m", "Nested"]);
  sh(work, ["add", "nested"]);
  sh(work, ["commit", "--quiet", "-m", "Link"]);
  sh(nested, ["commit", "--quiet", "--allow-empty", "-m", "Moved"]);
  sh(nested, ["config", "filter.probe.clean", `touch '${root}/ran'; cat`]);
  writeFileSync(`${nested}/.git/info/attributes`, "* filter=probe\n");
  writeFileSync(`${nested}/file`, "two\n");
  writeFileSync(
    `${work}/.gitmodules`,
    '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n\tignore = none\n',
  );

  await withGit((git) => git.stage([], { cwd: work }));

  expect(existsSync(`${root}/ran`)).toBe(false);
  expect(sh(work, ["ls-files", "--stage", "nested"])).toContain(
    sh(nested, ["rev-parse", "HEAD"]),
  );
});
