/**
 * The git settings a run has, made from the user's. Theirs can hold a login, in
 * a header, a URL or a credential helper, so only the keys named here are
 * copied.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- part of the block, which is made with plain Bun as a command is */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

/** As git lists them: the section and the name in small letters. */
const copied =
  /^(?:user\.(?:name|email)|init\.defaultbranch|merge\.conflictstyle|pull\.rebase|fetch\.prune|diff\.algorithm|core\.fsmonitor|(?:dot|hook)\..+)$/;

/** What a file is now, to tell when the made one is out of date. */
const mark = (path: string) => {
  try {
    const real = realpathSync(path);
    const { ino, size, mtimeMs, ctimeMs } = statSync(real);

    return `${real}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
  } catch {
    return "";
  }
};

const quoted = (value: string) =>
  value
    .replace(/[\\"]/g, "\\$&")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t");

/** A setting as a config file has it, under a header of its own. */
const written = (key: string, value: string | undefined) => {
  const [section = "", ...rest] = key.split(".");
  const name = rest.pop() ?? "";
  const sub = rest.join(".").replace(/[\\"]/g, "\\$&");

  // An empty subsection is one too, as in `[hook ""]`
  const header = rest.length > 0 ? `[${section} "${sub}"]` : `[${section}]`;

  return `${header}\n\t${name}${value === undefined ? "" : ` = "${quoted(value)}"`}\n`;
};

const current = (made: string, from: string) => {
  try {
    const marks: Array<[string, string]> = JSON.parse(
      readFileSync(from, "utf8"),
    );

    return existsSync(made) && marks.every(([path, was]) => mark(path) === was);
  } catch {
    return false;
  }
};

/** Whole or not at all, as another command may be reading it. */
const put = (path: string, text: string) => {
  writeFileSync(`${path}.${process.pid}`, text);
  renameSync(`${path}.${process.pid}`, path);
};

/**
 * The file made from `source` in `folder`, which no run can write. `git` is
 * started only when `source`, or a file it includes, has changed. Nothing where
 * there's no `source`, or git can't read it.
 */
export const madeGitConfig = (
  source: string,
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
) => {
  const name = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const made = `${folder}/${name}`;
  const from = `${made}.from`;

  if (current(made, from)) return made;

  if (!existsSync(source)) return undefined;

  const before = mark(source);

  const listed = spawnSync(
    "/usr/bin/git",
    [
      "config",
      "--file",
      source,
      "--includes",
      "--show-origin",
      "--null",
      "--list",
    ],
    {
      // Outside any repository, so no setting for one is taken
      cwd: "/",
      env: Object.fromEntries(
        Object.entries(env).filter(([key]) => !key.startsWith("GIT_")),
      ),
      encoding: "utf8",
    },
  );

  if (listed.status !== 0) return undefined;

  const fields = listed.stdout.split("\0");
  const read = new Map([[source, before]]);
  const settings: Array<string> = [];

  for (let index = 0; index + 1 < fields.length; index += 2) {
    const file = (fields[index] ?? "").replace(/^file:/, "");
    const entry = fields[index + 1] ?? "";
    const end = entry.indexOf("\n");
    const key = end < 0 ? entry : entry.slice(0, end);
    const value = end < 0 ? undefined : entry.slice(end + 1);

    if (!read.has(file)) read.set(file, mark(file));

    // One that isn't there yet counts too, for when it is
    if (key === "include.path" && value) {
      const included = resolve(
        dirname(file),
        value.replace(/^~(?=\/|$)/, env["HOME"] ?? "~"),
      );

      if (!read.has(included)) read.set(included, mark(included));
    }

    // A URL can hold a token in more places than can be told apart
    if (copied.test(key) && !entry.includes("://"))
      settings.push(written(key, value));
  }

  mkdirSync(folder, { recursive: true });
  put(made, settings.join(""));
  put(from, JSON.stringify([...read]));

  return made;
};
