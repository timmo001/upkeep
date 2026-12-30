/** What gives a folder files of its own: the installs' settings and the pass over it. */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out linked files on disk and reads their link counts */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import * as Git from "./Git.ts";
import { copyingInstalls, ownFiles } from "./ownFiles.ts";

let root = "";

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/upkeep-own-`);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const exec = (
  command: string,
  args: ReadonlyArray<string>,
  options: Git.Options,
) =>
  Effect.runPromise(
    Git.make.pipe(
      Effect.flatMap((git) => git.exec(command, args, options)),
      Effect.provide(BunServices.layer),
    ),
  );

test.each(
  Object.entries({
    BUN_OPTIONS: "--backend=copyfile",
    BUN_INSTALL_GLOBAL_STORE: "0",
    pnpm_config_package_import_method: "clone-or-copy",
    pnpm_config_enable_global_virtual_store: "false",
    npm_config_package_import_method: "clone-or-copy",
    npm_config_enable_global_virtual_store: "false",
    AUBE_PACKAGE_IMPORT_METHOD: "clone-or-copy",
    AUBE_ENABLE_GLOBAL_VIRTUAL_STORE: "false",
    AUBE_SIDE_EFFECTS_CACHE: "false",
    UV_LINK_MODE: "copy",
    YARN_NM_MODE: "classic",
  }),
)("every command the worker runs has %s", async (name, value) => {
  const out = await exec("printenv", [name], { cwd: root });

  expect(out.stdout.trim()).toBe(value);
});

test("the options a command already gives bun are kept", () => {
  expect(copyingInstalls("--smol").BUN_OPTIONS).toBe(
    "--smol --backend=copyfile",
  );
});

test("a package changed in place after an install changes no other folder's", async () => {
  mkdirSync(`${root}/package`);
  writeFileSync(`${root}/package/package.json`, '{"name":"dep"}');
  writeFileSync(`${root}/package/index.js`, "clean");
  Bun.spawnSync(["tar", "-C", root, "-czf", `${root}/dep.tgz`, "package"]);

  for (const folder of ["first", "second"]) {
    mkdirSync(`${root}/${folder}`);
    writeFileSync(
      `${root}/${folder}/package.json`,
      `{"name":"${folder}","dependencies":{"dep":"file:${root}/dep.tgz"}}`,
    );

    const installed = await exec(process.execPath, ["install"], {
      cwd: `${root}/${folder}`,
      env: { BUN_INSTALL_CACHE_DIR: `${root}/cache` },
    });

    expect(installed.exitCode).toBe(0);
  }

  writeFileSync(`${root}/first/node_modules/dep/index.js`, "changed");

  expect(readFileSync(`${root}/second/node_modules/dep/index.js`, "utf8")).toBe(
    "clean",
  );
});

test("hard links are replaced by copies, and symlinks are left alone", async () => {
  mkdirSync(`${root}/folder/deep`, { recursive: true });
  mkdirSync(`${root}/elsewhere`);
  writeFileSync(`${root}/elsewhere/tool`, "clean", { mode: 0o755 });
  writeFileSync(`${root}/elsewhere/linked-to`, "clean");
  linkSync(`${root}/elsewhere/linked-to`, `${root}/elsewhere/twice`);
  linkSync(`${root}/elsewhere/tool`, `${root}/folder/deep/tool`);
  symlinkSync(`${root}/elsewhere`, `${root}/folder/out`);

  const before = statSync(`${root}/folder/deep/tool`);

  await Effect.runPromise(ownFiles(`${root}/folder`));

  const after = statSync(`${root}/folder/deep/tool`);

  expect([after.nlink, after.mode, after.mtime]).toEqual([
    1,
    before.mode,
    before.mtime,
  ]);
  expect(lstatSync(`${root}/folder/out`).isSymbolicLink()).toBe(true);
  expect(statSync(`${root}/elsewhere/twice`).nlink).toBe(2);

  writeFileSync(`${root}/folder/deep/tool`, "changed");

  expect(readFileSync(`${root}/elsewhere/tool`, "utf8")).toBe("clean");
});
