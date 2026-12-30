/**
 * A folder an agent may write shares no file with anything else. A file
 * hard-linked from a package cache is the same file in every checkout that
 * installed it, so a change in place in one changes them all.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- Effect's FileSystem has no `lstat`, so its walk would follow symlinks out of the folder */
import { constants } from "node:fs";
import { copyFile, lstat, readdir, rename, rm, utimes } from "node:fs/promises";
import { Effect, Schema } from "effect";

/**
 * What makes an install copy its packages: bun, pnpm (both prefixes, as
 * releases before 11 read `npm_config_`), aube, uv and Yarn. npm only copies.
 * The plugin sets the same names for a run's shell (opencode/src/login.ts).
 */
export const copyingInstalls = (bunOptions = "") => ({
  // Bun has no name of its own for the backend; added after any options given
  BUN_OPTIONS: `${bunOptions} --backend=copyfile`.trim(),
  BUN_INSTALL_GLOBAL_STORE: "0",
  pnpm_config_package_import_method: "clone-or-copy",
  pnpm_config_enable_global_virtual_store: "false",
  npm_config_package_import_method: "clone-or-copy",
  npm_config_enable_global_virtual_store: "false",
  AUBE_PACKAGE_IMPORT_METHOD: "clone-or-copy",
  AUBE_ENABLE_GLOBAL_VIRTUAL_STORE: "false",
  // What a package's build left is linked into later installs, whatever the method
  AUBE_SIDE_EFFECTS_CACHE: "false",
  UV_LINK_MODE: "copy",
  YARN_NM_MODE: "classic",
});

export class StillShared extends Schema.TaggedError<StillShared>()(
  "StillShared",
  { path: Schema.String, message: Schema.String },
) {}

const own = async (file: string) => {
  const found = await lstat(file);

  if (found.nlink < 2) return;

  const copy = `${file}.upkeep-own`;

  try {
    // A reflink where the filesystem has them, so it takes no more room
    await copyFile(file, copy, constants.COPYFILE_FICLONE);
    await utimes(copy, found.atime, found.mtime);
    await rename(copy, file);
  } finally {
    await rm(copy, { force: true });
  }
};

const walk = async (folder: string): Promise<void> => {
  const entries = await readdir(folder, { withFileTypes: true });

  // One folder's files at a time, so a large tree doesn't run out of handles
  await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => own(`${folder}/${entry.name}`)),
  );

  for (const entry of entries)
    if (entry.isDirectory()) await walk(`${folder}/${entry.name}`);
};

/**
 * Replaces each hard link under a folder with a copy, without following
 * symlinks. For what the settings above don't reach: folders installed before
 * them, and bun's `file:` folders, which it links whatever the backend.
 */
export const ownFiles = (folder: string) =>
  Effect.tryPromise({
    try: () => walk(folder),
    catch: (cause) => new StillShared({ path: folder, message: String(cause) }),
  });
