/**
 * A run gets no OpenCode settings from its folder. The worker leaves them out
 * and puts a placeholder at each name, an empty config or a locked folder; this
 * mounts those read-only in the shell and refuses the file tools them.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const settingsNames = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
] as const;

const inside = "held";

export const settingsRefusal =
  "Refused: a run's file tools can't write a file named opencode.json or opencode.jsonc, or anything in a .opencode folder. The ones at the top of its folder can't be changed at all, so say so if the task needs that; others can be edited in the shell.";

const locked = (path: string) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });

  return stat !== undefined && (stat.mode & 0o222) === 0 ? stat : undefined;
};

const lockedFolder = (path: string) => locked(path)?.isDirectory() === true;

const isHeld = (path: string) =>
  path.endsWith("/.opencode")
    ? lockedFolder(path) &&
      readdirSync(path).join() === inside &&
      lockedFolder(`${path}/${inside}`) &&
      readdirSync(`${path}/${inside}`).length === 0
    : locked(path)?.isFile() === true && readFileSync(path, "utf8") === "{}\n";

const real = (directory: string) => {
  try {
    return realpathSync(directory);
  } catch {
    return undefined;
  }
};

/** The placeholders in a folder, to mount read-only, so nothing moves them. */
export const heldSettings = (directory: string | undefined) => {
  const folder = directory === undefined ? undefined : real(directory);

  return folder === undefined
    ? []
    : settingsNames.flatMap((name) => {
        const path = `${folder}/${name}`;

        return isHeld(path) ? [path] : [];
      });
};

/** What any run can write, so settings could be put above a folder in there. */
const shared = ["/tmp", "/var/tmp", "/dev/shm"];

/**
 * The first settings name in a folder above, up to the home folder: no run can
 * write there or higher, so what's in those is the user's own. It's only ever
 * named.
 */
export const above = (directory: string | undefined, home = homedir()) => {
  const top = real(home);
  let folder = directory === undefined ? undefined : real(directory);

  while (folder !== undefined && folder !== dirname(folder)) {
    folder = dirname(folder);

    if (folder === top) return undefined;

    for (const name of settingsNames) {
      const path = join(folder, name);

      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return path;
    }
  }

  return undefined;
};

/** Whether no settings can be loaded from the folder, or be put where they would be. */
export const covered = (directory: string | undefined) => {
  const folder = directory === undefined ? undefined : real(directory);

  return (
    folder !== undefined &&
    !shared.some((each) => `${folder}${sep}`.startsWith(`${each}${sep}`)) &&
    heldSettings(folder).length === settingsNames.length &&
    above(folder) === undefined
  );
};

/**
 * Whether a path has a settings file's name, at any depth. By name, as a shell
 * running beside a file tool can swap the folders above, but not rename what's
 * written.
 */
export const namesSettings = (path: string) => {
  const parts = resolve(path).split(sep);

  return (
    parts.includes(".opencode") ||
    settingsNames.some((name) => name === parts.at(-1))
  );
};
