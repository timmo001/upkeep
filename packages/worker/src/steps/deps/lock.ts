/**
 * Refreshing lockfiles after a manifest changes, which W4's `install` doesn't
 * do (it installs frozen, so an edited manifest would fail it): install where
 * a changed manifest has a lockfile, lock a Python project again with uv, move
 * one dependency within its range, and write a lockfile afresh for lock file
 * maintenance. Commands go through mise when the repository pins its tools.
 * Lifted from `pre-rebuild`'s bump job.
 */
import {
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Predicate,
  Schedule,
} from "effect";
import * as Lockfiles from "./engine/Lockfiles.ts";
import { pythonPathSources } from "./engine/PyProject.ts";
import { git, run } from "./shared.ts";

/** mise's own locks of the tools it installs, which only mise writes. */
export const miseLocks = /(^|\/)\.mise\/locks\//;

/**
 * Each lockfile, the package manager that writes it and its install. CI is
 * set, which makes pnpm freeze the lockfile the install has to change, so
 * pnpm's is told not to.
 */
const lockfiles: ReadonlyArray<
  readonly [string, string, ReadonlyArray<string>]
> = [
  ["bun.lock", "bun", ["install"]],
  ["bun.lockb", "bun", ["install"]],
  ["pnpm-lock.yaml", "pnpm", ["install", "--no-frozen-lockfile"]],
  ["package-lock.json", "npm", ["install"]],
  ["yarn.lock", "yarn", ["install"]],
];

/**
 * How npm answers when a version isn't served yet, though its own address
 * already answers: the installer reads the package's version list, which
 * lags, and then downloads the tarball, which can 404 for a while after.
 */
const notOnNpm =
  /No version matching|ERR_PNPM_NO_MATCHING_VERSION|\(but package exists\)|The latest release of \S+ is|ETARGET|No matching version found|\.tgz\b.*\b404\b|\b404\b.*\.tgz\b/;

/** Whether an install failed only because a new version isn't on npm yet. */
export const missingOnNpm = (output: string) => notOnNpm.test(output);

const lockfileIn = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (const entry of lockfiles) {
    if (yield* fs.exists(path.join(folder, entry[0]))) return entry;
  }

  return undefined;
});

/** Whether a repository pins its tools with mise. */
export const usesMise = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return (
    (yield* fs.exists(path.join(directory, "mise.toml"))) ||
    (yield* fs.exists(path.join(directory, ".mise.toml")))
  );
});

/** Runs a command through mise when the repository pins its tools. */
export const tool = (
  mise: boolean,
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) =>
  mise
    ? run(cwd, "mise", ["exec", "--", command, ...args])
    : run(cwd, command, args);

/**
 * Share one copy of each package in a bun.lock an install just wrote. Bun
 * keeps a nested copy while its range allows, so a library pinning a newer
 * @codemirror/view leaves the older one under its own CodeMirror
 * dependencies, and the two copies fail its typecheck. Drops those copies and
 * installs again; a lockfile it can't parse is left as it is.
 */
const dedupeBunLock = Effect.fnUntraced(function* (
  folder: string,
  mise: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(folder, "bun.lock");
  const text = yield* fs.readFileString(file);

  const deduped = yield* Effect.try({
    try: () => Lockfiles.dedupeBunLock(text),
    catch: (cause) => cause,
  }).pipe(Effect.option);

  if (Option.isNone(deduped) || deduped.value.dropped.length === 0) return;

  yield* fs.writeFileString(file, deduped.value.text);
  yield* tool(mise, "bun", ["install"], folder);
});

/**
 * Install where a changed manifest has a lockfile, in its own directory or
 * the repository's root, sharing one copy of each package in a bun.lock.
 * Returns the lockfiles to commit.
 */
export const install = Effect.fnUntraced(function* (
  directory: string,
  manifests: ReadonlyArray<string>,
  mise: boolean,
) {
  const path = yield* Path.Path;
  const done = new Set<string>();

  for (const manifest of manifests) {
    for (const folder of [path.dirname(manifest), "."]) {
      const found = yield* lockfileIn(path.join(directory, folder));

      if (found === undefined) continue;

      const lockfile = path.join(folder, found[0]);

      if (!done.has(lockfile)) {
        yield* tool(
          mise,
          found[1],
          found[2],
          path.join(directory, folder),
        ).pipe(
          // npm can still be catching up with a version just published
          Effect.retry({
            while: (error) =>
              Predicate.hasProperty(error, "message") &&
              missingOnNpm(String(error.message)),
            schedule: Schedule.exponential("15 seconds"),
            times: 5,
          }),
        );

        if (found[0] === "bun.lock")
          yield* dedupeBunLock(path.join(directory, folder), mise);

        done.add(lockfile);
      }

      break;
    }
  }

  return [...done];
});

/**
 * Move one dependency to a version within its range in the lockfile beside
 * its manifest, as Renovate's update-lockfile does: pnpm updates without
 * saving, Yarn upgrades to the newest release in the range, and Bun and npm,
 * which save the version to the manifest too, have it put back and install
 * again to keep the range.
 */
export const updateLocked = Effect.fnUntraced(function* (
  directory: string,
  manifest: string,
  lockfile: string,
  dependency: { readonly name: string; readonly version: string },
  mise: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (path.basename(lockfile) === "uv.lock") {
    const locked = Lockfiles.uvPackages(
      yield* fs.readFileString(path.join(directory, lockfile)),
    ).get(Lockfiles.pythonName(dependency.name));

    // What only builds the package isn't locked, so there's nothing to move
    if (locked === undefined) return;

    yield* tool(
      mise,
      "uv",
      [
        "lock",
        "--upgrade-package",
        // Where markers lock several versions, one can't be asked of them all
        locked.length > 1
          ? dependency.name
          : `${dependency.name}==${dependency.version}`,
      ],
      path.join(directory, path.dirname(lockfile)),
    );

    return;
  }

  const entry = lockfiles.find(([name]) => name === path.basename(lockfile));

  if (entry === undefined) return;

  const [, manager, reinstall] = entry;
  const pinned = `${dependency.name}@${dependency.version}`;
  const file = path.join(directory, manifest);
  const before = yield* fs.readFileString(file);

  // Berry's lockfile has its metadata at the top level, Yarn 1's doesn't
  const berry =
    manager === "yarn" &&
    /^__metadata:/m.test(
      yield* fs.readFileString(path.join(directory, lockfile)),
    );

  const args = Match.value(manager).pipe(
    Match.when("pnpm", () => ["update", "--no-save", pinned]),
    Match.when("yarn", () =>
      berry ? ["up", "-R", dependency.name] : ["upgrade", dependency.name],
    ),
    Match.when("npm", () => ["install", "--no-audit", pinned]),
    Match.orElse(() => ["update", pinned]),
  );

  yield* tool(mise, manager, args, path.dirname(file));

  if ((yield* fs.readFileString(file)) === before) return;

  yield* fs.writeFileString(file, before);

  yield* tool(
    mise,
    manager,
    reinstall,
    path.join(directory, path.dirname(lockfile)),
  );
});

/**
 * Which uv.lock files take in each pyproject.toml: the nearest at or above it,
 * and those of every project that depends on it by path, which lock its
 * dependencies too.
 */
export const uvLocks = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const tracked = new Map(
    (yield* git(directory, ["ls-files", "-z"]))
      .split("\0")
      .filter((file) => file !== "" && !miseLocks.test(file))
      .map((file) => [file, ""]),
  );

  const dependants = new Map<string, Array<string>>();

  for (const manifest of tracked.keys()) {
    if (path.basename(manifest) !== "pyproject.toml") continue;

    const text = yield* fs.readFileString(path.join(directory, manifest));

    // One that isn't TOML, such as a template's, depends on nothing
    const sources = yield* Effect.try({
      try: () => pythonPathSources(text),
      catch: (cause) => cause,
    }).pipe(Effect.orElseSucceed(() => []));

    for (const source of sources) {
      const target = path.join(
        path.dirname(manifest),
        source,
        "pyproject.toml",
      );

      dependants.set(target, [...(dependants.get(target) ?? []), manifest]);
    }
  }

  return (manifest: string) => {
    const projects = new Set([manifest]);

    // A set also visits what's added to it on the way
    for (const project of projects)
      for (const dependant of dependants.get(project) ?? [])
        projects.add(dependant);

    return [
      ...new Set(
        [...projects].flatMap(
          (project) => Lockfiles.nearest(project, tracked, ["uv.lock"]) ?? [],
        ),
      ),
    ];
  };
});

/**
 * Lock again every uv.lock that takes in an edited pyproject.toml, asking
 * PyPI anew about the packages just moved, which uv's cache may not have yet.
 */
export const relock = Effect.fnUntraced(function* (
  directory: string,
  edited: ReadonlyArray<string>,
  moved: ReadonlyArray<string>,
  mise: boolean,
) {
  const path = yield* Path.Path;

  const manifests = edited.filter(
    (file) => path.basename(file) === "pyproject.toml",
  );

  if (manifests.length === 0) return;

  for (const lockfile of new Set(manifests.flatMap(yield* uvLocks(directory))))
    yield* tool(
      mise,
      "uv",
      ["lock", ...moved.flatMap((name) => ["--refresh-package", name])],
      path.join(directory, path.dirname(lockfile)),
    );
});

/**
 * Whether `regenerate` can write a lockfile afresh. bun.lockb isn't one, as
 * Bun now writes a text bun.lock in its place, and mise's own locks of its
 * tools are only mise's to write.
 */
export const regenerates = (lockfile: string) => {
  const name = lockfile.split("/").at(-1);

  return (
    !miseLocks.test(lockfile) &&
    (name === "uv.lock" ||
      lockfiles.some(([known]) => known !== "bun.lockb" && known === name))
  );
};

/** A held package an upgrade would have moved all the same. */
export interface Moved {
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

/** The held packages a uv.lock has at another version than it did. */
export const movedHeld = (
  before: string,
  after: string,
  held: ReadonlySet<string>,
): ReadonlyArray<Moved> => {
  const now = Lockfiles.uvPackages(after);

  return [...Lockfiles.uvPackages(before)].flatMap(([name, versions]) => {
    const from = versions.join(" and ");
    // One nothing needs any more is dropped, which moves it nowhere
    const to = now.get(name)?.join(" and ");

    return held.has(name) && to !== undefined && to !== from
      ? [{ name, from, to }]
      : [];
  });
};

/**
 * Upgrade everything a uv.lock locks but what's held. uv keeps the version of
 * a package it isn't asked to upgrade only while the others allow it, so where
 * a held one moved the file is put back as it was, and it's returned.
 */
const upgradeUv = Effect.fnUntraced(function* (
  directory: string,
  lockfile: string,
  mise: boolean,
  held: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, lockfile);
  const before = yield* fs.readFileString(file);

  yield* tool(
    mise,
    "uv",
    [
      "lock",
      ...(held.size === 0
        ? ["--upgrade"]
        : [...Lockfiles.uvPackages(before).keys()]
            .filter((name) => !held.has(name))
            .flatMap((name) => ["--upgrade-package", name])),
    ],
    path.dirname(file),
  );

  if (held.size === 0) return [];

  const moved = movedHeld(before, yield* fs.readFileString(file), held);

  if (moved.length > 0) yield* fs.writeFileString(file, before);

  return moved;
});

/**
 * Removes the `node_modules` of the other packages an npm lockfile covers, as
 * what's nested there would be written back as it was. Only inside the
 * lockfile's folder, through no symlink, and nothing Git tracks.
 */
const removeNestedModules = Effect.fnUntraced(function* (lockfile: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(lockfile);
  const root = yield* fs.realPath(directory);

  for (const covered of Lockfiles.npmPackageFolders(
    yield* fs.readFileString(lockfile),
  )) {
    const folder = path.join(directory, covered);

    // A symlink or a `..` on the way resolves to somewhere else
    const real = yield* fs
      .realPath(folder)
      .pipe(Effect.orElseSucceed(() => ""));

    if (real !== `${root}/${covered}`) continue;

    if ((yield* git(folder, ["ls-files", "--", "node_modules"])) !== "")
      continue;

    yield* fs.remove(path.join(folder, "node_modules"), {
      recursive: true,
      force: true,
    });
  }
});

/**
 * Delete a lockfile and install again, as Renovate's lock file maintenance
 * does, so everything the manifests allow moves to its latest. uv upgrades
 * its own where it is, leaving the held packages; those that stopped it are
 * returned.
 */
export const regenerate = Effect.fnUntraced(function* (
  directory: string,
  lockfile: string,
  mise: boolean,
  held: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (!regenerates(lockfile)) return [];

  if (path.basename(lockfile) === "uv.lock")
    return yield* upgradeUv(directory, lockfile, mise, held);

  const entry = lockfiles.find(([name]) => name === path.basename(lockfile));

  if (entry === undefined) return [];

  // Before the lockfile goes: it names them
  if (entry[1] === "npm")
    yield* removeNestedModules(path.join(directory, lockfile));

  yield* fs.remove(path.join(directory, lockfile));

  // Left there, the new lockfile is written back from what's installed: pnpm
  // from its record of it, npm from the packages themselves
  const installed = {
    pnpm: "node_modules/.pnpm/lock.yaml",
    npm: "node_modules",
  }[entry[1]];

  if (installed !== undefined)
    yield* fs.remove(path.join(directory, path.dirname(lockfile), installed), {
      recursive: true,
      force: true,
    });

  yield* tool(
    mise,
    entry[1],
    entry[2],
    path.join(directory, path.dirname(lockfile)),
  );

  return [];
});
