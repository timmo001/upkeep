/**
 * A run gets no OpenCode settings from its folder. The worker leaves them out
 * and puts a placeholder at each name, an empty config or a locked folder; this
 * mounts those read-only in the shell and refuses the file tools them.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

export const settingsNames = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
] as const;

const inside = "held";

export const settingsRefusal =
  "Refused: a run can't change opencode.json, opencode.jsonc or .opencode. If the task needs one changed, say that you can't.";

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

/** Whether no settings can be loaded from the folder, or be put where they would be. */
export const covered = (directory: string | undefined) => {
  const folder = directory === undefined ? undefined : real(directory);

  return (
    folder !== undefined &&
    !shared.some((each) => `${folder}${sep}`.startsWith(`${each}${sep}`)) &&
    heldSettings(folder).length === settingsNames.length
  );
};

/** Whether a path is one of the run's folder's settings, or in one. */
export const inSettings = (target: string, directory: string) => {
  const folders = [resolve(directory), real(directory) ?? resolve(directory)];

  return folders.some((folder) =>
    settingsNames.some(
      (name) =>
        target === `${folder}/${name}` ||
        target.startsWith(`${folder}/${name}/`),
    ),
  );
};
