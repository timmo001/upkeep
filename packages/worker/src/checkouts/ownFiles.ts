/**
 * A folder an agent may write shares no file with anything else. A file
 * hard-linked from a package cache is the same file in every checkout that
 * installed it, so a change in place in one changes them all.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- Effect's FileSystem has no `lstat` or `O_NOFOLLOW`, so it would follow links an agent planted */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  type FileHandle,
  lstat,
  open,
  readdir,
  rename,
  unlink,
} from "node:fs/promises";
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

/** Where a test changes the folder under the pass. */
export interface Between {
  /** Before a linked file or a folder inside is opened. */
  readonly opening?: () => void;
  /** Before an opened file is copied. */
  readonly copying?: () => void;
  /** Before a copy takes its file's name. */
  readonly renaming?: () => void;
}

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;

// The folder may be written while this runs, outside the block, so nothing is
// reached by a path that could since lead elsewhere: only by a name in a folder
// that's held open. No link is followed
const held = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

const within = (folder: FileHandle, name: Buffer) =>
  Buffer.concat([Buffer.from(`${held(folder)}/`), name]);

const openFile = (path: Buffer) =>
  open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);

/** What a name that has gone, or is another kind of thing now, fails with. */
const moved = new Set(["ENOENT", "ELOOP", "ENOTDIR", "EISDIR", "ENXIO"]);

const unlessMoved = (work: Promise<void>, lost?: () => void) =>
  work.catch((error: NodeJS.ErrnoException) => {
    if (!moved.has(error.code ?? "")) throw error;
    lost?.();
  });

const own = async (folder: FileHandle, name: Buffer, between: Between) => {
  between.opening?.();

  const file = await openFile(within(folder, name));

  try {
    const found = await file.stat();

    if (!found.isFile() || found.nlink < 2) return;

    between.copying?.();

    const copy = within(folder, Buffer.from(`.upkeep-own-${randomUUID()}`));

    try {
      // A reflink where the filesystem has them, so it takes no more room
      await copyFile(
        held(file),
        copy,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );

      const made = await openFile(copy);

      try {
        const its = await made.stat();

        if (!its.isFile() || its.nlink > 1) return;

        await made.chmod(found.mode & 0o777);
        await made.utimes(found.atime, found.mtime);
      } finally {
        await made.close();
      }

      between.renaming?.();

      const now = await lstat(within(folder, name));

      if (
        now.ino === found.ino &&
        now.dev === found.dev &&
        now.size === found.size &&
        now.mtimeMs === found.mtimeMs
      )
        await rename(copy, within(folder, name));
    } finally {
      // A folder put in the copy's place stays: nothing here removes one whole
      await unlessMoved(unlink(copy));
    }
  } finally {
    await file.close();
  }
};

/** Names looked at together, so a large folder doesn't run out of handles. */
const atOnce = 64;

/**
 * Copies the linked files under a folder. Says where one unsettled name is, from
 * the folder: a linked file, as a copy isn't sure to have taken its place, or a
 * listed name that's gone or another kind of thing, as what it named may now be
 * in a folder already walked.
 */
const walk = async (
  path: string | Buffer,
  between: Between,
): Promise<string | undefined> => {
  const folder = await open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let unsettled: string | undefined;

  try {
    // As latin1 keeps each byte: Bun gives no kinds beside names as buffers
    const listed = await readdir(held(folder), {
      encoding: "latin1",
      withFileTypes: true,
    });

    const folders: Array<Buffer> = [];

    for (let from = 0; from < listed.length; from += atOnce) {
      // All settle before the folder closes: a later one would reach through
      // a number that's another folder's by then
      const settled = await Promise.allSettled(
        listed.slice(from, from + atOnce).map((entry) => {
          const name = Buffer.from(entry.name, "latin1");

          const unsettle = () => {
            unsettled = name.toString();
          };

          return unlessMoved(
            (async () => {
              const found = await lstat(within(folder, name));
              const linked = found.isFile() && found.nlink > 1;

              if (
                linked ||
                (entry.isDirectory() && !found.isDirectory()) ||
                (entry.isFile() && !found.isFile())
              )
                unsettle();

              if (found.isDirectory()) folders.push(name);
              else if (linked) await own(folder, name, between);
            })(),
            unsettle,
          );
        }),
      );

      const failed = settled.find((each) => each.status === "rejected");

      if (failed !== undefined) throw failed.reason;
    }

    for (const name of folders) {
      between.opening?.();
      await unlessMoved(
        walk(within(folder, name), between).then((inside) => {
          if (inside !== undefined) unsettled = `${name.toString()}/${inside}`;
        }),
        () => {
          unsettled = name.toString();
        },
      );
    }

    return unsettled;
  } finally {
    await folder.close();
  }
};

/** How many walks may come across an unsettled name before the pass gives up. */
const walks = 5;

/**
 * Replaces each hard link under a folder with a copy, without following
 * symlinks. For what the settings above don't reach: folders installed before
 * them, and bun's `file:` folders, which it links whatever the backend.
 *
 * A file that changes or moves while it's copied keeps its links, and one moved
 * to a folder already walked isn't seen, so the folder is walked until a walk
 * comes across no link and loses no name, and `StillShared` if none does.
 *
 * Only on Linux, which has `/proc` to hold a folder by. macOS has no block to
 * keep an agent out of the rest either.
 */
export const ownFiles = (
  folder: string,
  between: Between = {},
): Effect.Effect<void, StillShared> =>
  process.platform !== "linux"
    ? Effect.void
    : Effect.gen(function* () {
        let unsettled: string | undefined;

        for (let walked = 0; walked < walks; walked++) {
          unsettled = yield* Effect.tryPromise({
            try: () => walk(folder, between),
            catch: (cause) =>
              new StillShared({ path: folder, message: String(cause) }),
          });

          if (unsettled === undefined) return;
        }

        return yield* new StillShared({
          path: folder,
          message: `${folder}/${unsettled} was still linked, or kept changing, after ${walks} walks`,
        });
      });
