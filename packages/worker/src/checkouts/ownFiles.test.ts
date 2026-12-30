/** What gives a folder files of its own: the installs' settings and the pass over it. */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out linked files on disk and reads their link counts */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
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

test("a name planted where a copy might go is never written through", async () => {
  mkdirSync(`${root}/folder`);
  writeFileSync(`${root}/private`, "private");
  writeFileSync(`${root}/folder/x`, "agent");
  linkSync(`${root}/folder/x`, `${root}/folder/x-again`);
  symlinkSync(`${root}/private`, `${root}/folder/x.upkeep-own`);

  await Effect.runPromise(ownFiles(`${root}/folder`));

  expect(readFileSync(`${root}/private`, "utf8")).toBe("private");
  expect(lstatSync(`${root}/folder/x.upkeep-own`).isSymbolicLink()).toBe(true);
  expect(statSync(`${root}/folder/x`).nlink).toBe(1);
  expect(readdirSync(`${root}/folder`).sort()).toEqual([
    "x",
    "x-again",
    "x.upkeep-own",
  ]);
});

/** A folder with a linked file, and a private one the pass mustn't reach. */
const linked = () => {
  mkdirSync(`${root}/folder/deep`, { recursive: true });
  mkdirSync(`${root}/private`);
  writeFileSync(`${root}/cached`, "cached");
  writeFileSync(`${root}/private/file`, "private");
  linkSync(`${root}/cached`, `${root}/folder/deep/file`);
  linkSync(`${root}/private/file`, `${root}/private/again`);
};

/** Runs `change` the `nth` time the pass gets to a step. */
const at = (nth: number, change: () => void) => {
  let times = 0;

  return () => {
    if (++times === nth) change();
  };
};

const swapFolder = () => {
  renameSync(`${root}/folder/deep`, `${root}/folder/was`);
  symlinkSync(`${root}/private`, `${root}/folder/deep`);
};

const swapFile = () => {
  rmSync(`${root}/folder/deep/file`);
  symlinkSync(`${root}/private/file`, `${root}/folder/deep/file`);
};

const untouched = () => {
  expect(readdirSync(`${root}/private`).sort()).toEqual(["again", "file"]);
  expect(statSync(`${root}/private/file`).nlink).toBe(2);
  expect(readFileSync(`${root}/private/file`, "utf8")).toBe("private");
};

test.each([
  ["before it's opened", { opening: at(1, swapFolder) }],
  ["before its file is opened", { opening: at(2, swapFolder) }],
  ["before its file is copied", { copying: at(1, swapFolder) }],
])("a folder swapped for a link %s leads the pass nowhere", async (_, seam) => {
  linked();

  await Effect.runPromise(ownFiles(`${root}/folder`, seam));

  untouched();

  // The folder moved aside still gets its own copy, then or on the next walk
  if (lstatSync(`${root}/folder/deep`).isSymbolicLink())
    expect(readFileSync(`${root}/folder/was/file`, "utf8")).toBe("cached");
});

test.each([
  ["before it's opened", { opening: at(2, swapFile) }],
  ["before it's copied", { copying: at(1, swapFile) }],
])("a file swapped for a link %s is left, not followed", async (_, seam) => {
  linked();

  await Effect.runPromise(ownFiles(`${root}/folder`, seam));

  expect(lstatSync(`${root}/folder/deep/file`).isSymbolicLink()).toBe(true);
  expect(readdirSync(`${root}/folder/deep`)).toEqual(["file"]);
  untouched();
});

test("a linked file that keeps being written fails the pass", async () => {
  linked();

  const pass = ownFiles(`${root}/folder`, {
    copying: () => appendFileSync(`${root}/cached`, "more"),
  });

  await expect(Effect.runPromise(pass)).rejects.toThrow(
    "folder/deep/file was still linked, or kept changing",
  );
});

test("a folder moved before it's opened still gets its own copy", async () => {
  linked();

  await Effect.runPromise(
    ownFiles(`${root}/folder`, {
      opening: at(1, () =>
        renameSync(`${root}/folder/deep`, `${root}/folder/was`),
      ),
    }),
  );

  expect(statSync(`${root}/folder/was/file`).nlink).toBe(1);
});

test("a folder removed while the pass runs ends it well", async () => {
  linked();

  await Effect.runPromise(
    ownFiles(`${root}/folder`, {
      opening: at(1, () =>
        rmSync(`${root}/folder/deep`, { recursive: true, force: true }),
      ),
    }),
  );

  expect(readdirSync(`${root}/folder`)).toEqual([]);
});

test("a copy swapped for a link to its file leaves no link", async () => {
  linked();

  await Effect.runPromise(
    ownFiles(`${root}/folder`, {
      renaming: at(1, () => {
        const deep = `${root}/folder/deep`;
        const copy = readdirSync(deep).find((name) => name !== "file");

        rmSync(`${deep}/${copy}`);
        linkSync(`${deep}/file`, `${deep}/${copy}`);
      }),
    }),
  );

  expect(statSync(`${root}/folder/deep/file`).nlink).toBe(1);
  expect(readdirSync(`${root}/folder/deep`)).toEqual(["file"]);
});

test("a folder put in a copy's place is left, and the file is still copied", async () => {
  linked();

  await Effect.runPromise(
    ownFiles(`${root}/folder`, {
      renaming: at(1, () => {
        const deep = `${root}/folder/deep`;
        const copy = readdirSync(deep).find((name) => name !== "file");

        rmSync(`${deep}/${copy}`);
        mkdirSync(`${deep}/${copy}`);
      }),
    }),
  );

  expect(statSync(`${root}/folder/deep/file`).nlink).toBe(1);
  expect(readdirSync(`${root}/folder/deep`)).toHaveLength(2);
});

test("a name that isn't text is copied too", async () => {
  mkdirSync(`${root}/folder`);
  writeFileSync(`${root}/cached`, "cached");

  const name = Buffer.concat([
    Buffer.from(`${root}/folder/bad-`),
    Buffer.from([0xff]),
  ]);

  linkSync(`${root}/cached`, name);

  await Effect.runPromise(ownFiles(`${root}/folder`));

  expect([statSync(name).nlink, readFileSync(name, "utf8")]).toEqual([
    1,
    "cached",
  ]);
});
