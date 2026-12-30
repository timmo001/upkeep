/**
 * What stands at the names OpenCode reads settings from, in a run's folder: an
 * empty config at each file's, and a locked folder, holding one more, at
 * `.opencode`'s. The plugin knows the same shapes.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- `FileSystem` has no `lstat`, and a link must not pass for a placeholder */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const fileNames = ["opencode.json", "opencode.jsonc"] as const;

export const folderName = ".opencode";

export const settingsNames = [...fileNames, folderName] as const;

export const placeholderText = "{}\n";

/** The one empty folder in a placeholder, which nothing can remove while it's locked. */
const inside = "held";

const found = (path: string) => lstatSync(path, { throwIfNoEntry: false });

const locked = (path: string) => ((found(path)?.mode ?? 0o222) & 0o222) === 0;

const isPlaceholderFile = (path: string) =>
  found(path)?.isFile() === true &&
  readFileSync(path, "utf8") === placeholderText;

/** A placeholder folder, whole or half made or half taken away. */
const isPlaceholderFolder = (path: string) =>
  found(path)?.isDirectory() === true &&
  ["", inside].includes(readdirSync(path).join()) &&
  (!existsSync(join(path, inside)) ||
    (found(join(path, inside))?.isDirectory() === true &&
      readdirSync(join(path, inside)).length === 0));

const placeholder = (path: string) =>
  path.endsWith(folderName)
    ? isPlaceholderFolder(path)
    : isPlaceholderFile(path);

export const isHeld = (path: string) =>
  path.endsWith(folderName)
    ? isPlaceholderFolder(path) &&
      existsSync(join(path, inside)) &&
      locked(path) &&
      locked(join(path, inside))
    : isPlaceholderFile(path) && locked(path);

const open = (path: string) => {
  chmodSync(path, 0o755);

  if (existsSync(join(path, inside))) {
    chmodSync(join(path, inside), 0o755);
    rmdirSync(join(path, inside));
  }
};

/** Takes a name's placeholder away; anything else is left. */
export const take = (path: string) => {
  if (!placeholder(path)) return;

  if (!path.endsWith(folderName)) return rmSync(path, { force: true });

  open(path);
  rmdirSync(path);
};

/** Puts a name's placeholder where there's nothing, or only one. */
export const hold = (path: string) => {
  if (isHeld(path)) return;

  take(path);

  if (path.endsWith(folderName)) {
    mkdirSync(join(path, inside), { recursive: true });
    chmodSync(join(path, inside), 0o555);
  } else writeFileSync(path, placeholderText, { flag: "wx" });

  chmodSync(path, path.endsWith(folderName) ? 0o555 : 0o444);
};

/**
 * The first settings name in a folder above, up to the home folder: no run can
 * write there or higher, so what's in those is the user's own. It's never moved
 * or covered.
 */
export const above = (directory: string, home = homedir()) => {
  const top = realpathSync(home);
  let folder = realpathSync(directory);

  while (folder !== dirname(folder)) {
    folder = dirname(folder);

    if (folder === top) return undefined;

    for (const name of settingsNames) {
      const path = join(folder, name);

      if (found(path) !== undefined) return path;
    }
  }

  return undefined;
};

const bwrap = "/usr/bin/bwrap";

/**
 * The command that runs one of the worker's own `git` in a covered folder, with
 * the files mounted: a conflict would otherwise write one over its placeholder.
 */
export const shielded = (cwd: string) => {
  let root = resolve(cwd);

  while (!existsSync(join(root, ".git")) && root !== dirname(root))
    root = dirname(root);

  const held = fileNames.flatMap((name) => {
    const path = join(root, name);

    return isHeld(path) ? ["--ro-bind", path, path] : [];
  });

  // The same switch the plugin has, for a machine where bwrap can't run
  const without = process.env["UPKEEP_NO_BWRAP"] === "1" || !existsSync(bwrap);

  return held.length === 0 || without
    ? undefined
    : {
        command: bwrap,
        args: ["--dev-bind", "/", "/", "--die-with-parent", ...held, "--"],
      };
};
