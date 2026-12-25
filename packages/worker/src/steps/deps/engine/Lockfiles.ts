/**
 * Lockfiles: the version a package.json's npm dependencies are locked at,
 * read from bun.lock, pnpm-lock.yaml, package-lock.json or yarn.lock the way
 * Renovate's npm manager reads its lockfiles, so a range can move within
 * itself. Renovate's bun manager reads no versions, so bun.lock goes further.
 * bun.lock can also be deduped, as Bun has no dedupe of its own. uv.lock
 * gives a pyproject.toml's locked versions the same way.
 */
import semver from "semver";
import { Option, Predicate, Result, Schema } from "effect";
import { Yaml } from "effect/encoding";
import { compareVersions, parseVersion } from "./Planner.ts";

/** The lockfiles read, in the order the job installs with them. */
export const names = [
  "bun.lock",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
] as const;

/** The dependency types a lockfile pins for a package. */
export const lockedTypes: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
]);

/**
 * A lockfile's locked version of one dependency: of the package.json in
 * `directory`, relative to the lockfile's own, by its type, name and the
 * value package.json gives it.
 */
export type Locked = (
  directory: string,
  depType: string,
  depName: string,
  value: string,
) => string | undefined;

const dirname = (file: string) =>
  file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";

/**
 * The nearest lockfile at or above a manifest: a package.json's, unless
 * `candidates` names another kind.
 */
export const nearest = (
  file: string,
  files: ReadonlyMap<string, string>,
  candidates: ReadonlyArray<string> = names,
) => {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const found = candidates
      .map((name) => (directory === "" ? name : `${directory}/${name}`))
      .find((lock) => files.has(lock));

    if (found !== undefined) return found;

    if (directory === "") return undefined;
  }
};

/** A package.json's directory relative to its lockfile's, `""` at its root. */
export const relative = (file: string, lockfile: string) => {
  const directory = dirname(file);
  const root = dirname(lockfile);

  return root === "" ? directory : directory.slice(root.length + 1);
};

const valid = (version: string | undefined) =>
  version === undefined ? undefined : (semver.valid(version) ?? undefined);

const BunLock = Schema.Struct({
  workspaces: Schema.Record(
    Schema.String,
    Schema.Struct({ name: Schema.optional(Schema.String) }),
  ),
  packages: Schema.optional(
    Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
  ),
});

/**
 * bun.lock, JSONC: each workspace by its path, and each package by its name,
 * or by its workspace's name and its own where the workspace has its own
 * copy. Its first entry is `name@version`.
 */
const bunLock = (text: string): Locked => {
  const lock = Schema.decodeUnknownSync(BunLock)(Bun.JSONC.parse(text));

  return (directory, _depType, depName) => {
    const workspace = lock.workspaces[directory]?.name;

    const own =
      workspace === undefined
        ? undefined
        : lock.packages?.[`${workspace}/${depName}`];

    const entry = (own ?? lock.packages?.[depName])?.[0];

    return Predicate.isString(entry)
      ? valid(entry.slice(entry.lastIndexOf("@") + 1))
      : undefined;
  };
};

/**
 * A bun.lock package entry's third item: the ranges it gives its
 * dependencies, and whether it ships inside its parent.
 */
const BunInfo = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(
    Schema.Record(Schema.String, Schema.String),
  ),
  peerDependencies: Schema.optional(
    Schema.Record(Schema.String, Schema.String),
  ),
  bundled: Schema.optional(Schema.Boolean),
});

/** A bun.lock key's package names, `a/@b/c/d` being `a`, `@b/c` and `d`. */
const bunKeyNames = (key: string) => key.match(/(@[^/]+\/)?[^/]+/g) ?? [];

/**
 * Drop the nested bun.lock entries an install left behind: a parent's own
 * copy of a package that's older than the copy it would get without one, the
 * nearest above it, where that copy takes its range too. Bun keeps a locked
 * copy as long as its range allows it, so when a dependency moves the
 * top-level copy on, its siblings' copies stay put, and two copies of one
 * package can fail a typecheck. Newer and bundled copies stay, as do entries
 * with their own nested ones, and installing again settles the rest. Throws
 * when the lockfile can't be parsed.
 */
export const dedupeBunLock = (text: string) => {
  const packages =
    Schema.decodeUnknownSync(BunLock)(Bun.JSONC.parse(text)).packages ?? {};

  const keys = Object.keys(packages);

  const version = (key: string) => {
    const id = packages[key]?.[0];

    return Predicate.isString(id)
      ? valid(id.slice(id.lastIndexOf("@") + 1))
      : undefined;
  };

  const info = (key: string) =>
    Option.getOrUndefined(
      Schema.decodeUnknownOption(BunInfo)(packages[key]?.[2]),
    );

  const dropped = keys.filter((key) => {
    const names = bunKeyNames(key);
    const name = names.at(-1);
    const parents = names.slice(0, -1);
    const own = version(key);

    if (name === undefined || parents.length === 0 || own === undefined)
      return false;

    if (info(key)?.bundled === true) return false;

    if (keys.some((other) => other.startsWith(`${key}/`))) return false;

    const parent = info(parents.join("/"));

    const range =
      parent?.dependencies?.[name] ??
      parent?.optionalDependencies?.[name] ??
      parent?.peerDependencies?.[name];

    const above = parents
      .map((_, index) => [...parents.slice(0, index), name].join("/"))
      .reverse()
      .find((candidate) => packages[candidate] !== undefined);

    const shared = above === undefined ? undefined : version(above);

    return (
      range !== undefined &&
      shared !== undefined &&
      semver.lt(own, shared) &&
      semver.satisfies(shared, range)
    );
  });

  // Each entry sits on one line, starting with its quoted key
  const starts = dropped.map((key) => `${JSON.stringify(key)}: [`);

  return {
    dropped,
    text: text
      .split("\n")
      .filter(
        (line) => !starts.some((start) => line.trimStart().startsWith(start)),
      )
      .join("\n"),
  };
};

const PnpmVersion = Schema.Union([
  Schema.String,
  Schema.Struct({ version: Schema.optional(Schema.String) }),
]);

const PnpmImporter = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, PnpmVersion)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, PnpmVersion)),
  optionalDependencies: Schema.optional(
    Schema.Record(Schema.String, PnpmVersion),
  ),
});

const PnpmLock = Schema.Struct({
  ...PnpmImporter.fields,
  importers: Schema.optional(Schema.Record(Schema.String, PnpmImporter)),
});

/**
 * pnpm-lock.yaml: each workspace by its path, `.` at the root, or the root
 * alone at the top level before workspaces. A version carries its peers in
 * brackets, and the main lockfile is the last YAML document.
 */
const pnpmLock = (text: string): Locked => {
  const lock = Schema.decodeUnknownSync(PnpmLock)(
    Result.getOrThrow(Yaml.parse(text.split(/^---\s*$/m).at(-1) ?? "")),
  );

  return (directory, depType, depName) => {
    const importer =
      lock.importers === undefined
        ? directory === ""
          ? lock
          : undefined
        : lock.importers[directory === "" ? "." : directory];

    const entry =
      depType === "dependencies" ||
      depType === "devDependencies" ||
      depType === "optionalDependencies"
        ? importer?.[depType]?.[depName]
        : undefined;

    const version = Predicate.isString(entry) ? entry : entry?.version;

    return valid(version?.split("(")[0]?.trim());
  };
};

const NpmPackage = Schema.Struct({ version: Schema.optional(Schema.String) });

const PackageLock = Schema.Struct({
  packages: Schema.optional(Schema.Record(Schema.String, NpmPackage)),
  dependencies: Schema.optional(Schema.Record(Schema.String, NpmPackage)),
});

const decodePackageLock = Schema.decodeUnknownOption(
  Schema.fromJsonString(PackageLock),
);

/**
 * The folders of the packages a package-lock.json covers besides its own: its
 * `packages` keys that aren't installed under a node_modules.
 */
export const npmPackageFolders = (text: string) =>
  Object.keys(
    Option.getOrUndefined(decodePackageLock(text))?.packages ?? {},
  ).filter((key) => key !== "" && !key.split("/").includes("node_modules"));

/**
 * package-lock.json: each installed package by its path, where Node would
 * resolve it from the workspace, its own node_modules then the root's.
 * Version 1 lockfiles list the root's dependencies alone.
 */
const packageLock = (text: string): Locked => {
  const lock = Schema.decodeUnknownSync(PackageLock)(JSON.parse(text));

  return (directory, _depType, depName) => {
    if (lock.packages === undefined)
      return directory === ""
        ? valid(lock.dependencies?.[depName]?.version)
        : undefined;

    const paths = [
      ...(directory === "" ? [] : [`${directory}/node_modules/${depName}`]),
      `node_modules/${depName}`,
    ];

    return valid(
      paths
        .map((path) => lock.packages?.[path]?.version)
        .find((version) => version !== undefined),
    );
  };
};

/**
 * yarn.lock, Yarn 1 or Berry: entries keyed by every `name@range` they
 * resolve, Berry's ranges with an `npm:` protocol, then an indented version.
 */
const yarnLock = (text: string): Locked => {
  const versions = new Map<string, string>();
  let keys: ReadonlyArray<string> = [];

  for (const line of text.split("\n")) {
    if (/^[^\s#].*:$/.test(line)) {
      keys = line
        .slice(0, -1)
        .split(/,\s*/)
        .map((key) => key.replace(/^"|"$/g, ""));

      continue;
    }

    const version = /^ {2}version:? "?(?<version>[^"\s]+)"?\s*$/.exec(line)
      ?.groups?.version;

    if (version === undefined) continue;

    for (const key of keys) {
      const at = key.indexOf("@", 1);

      if (at > 0)
        versions.set(
          `${key.slice(0, at)}@${key.slice(at + 1).replace(/^npm:/, "")}`,
          version,
        );
    }

    keys = [];
  }

  return (_directory, _depType, depName, value) =>
    valid(versions.get(`${depName}@${value.replace(/^npm:/, "")}`));
};

const UvLock = Schema.Struct({
  package: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        version: Schema.optional(Schema.String),
      }),
    ),
  ),
});

/** A Python package's name as PEP 503 normalizes it. */
export const pythonName = (name: string) =>
  name.toLowerCase().replace(/[-_.]+/g, "-");

/**
 * uv.lock's versions of each package by its normalized name, lowest first.
 * There's more than one where resolution markers lock different versions.
 */
export const uvPackages = (text: string) => {
  const versions = new Map<string, Array<string>>();

  for (const entry of Schema.decodeUnknownSync(UvLock)(Bun.TOML.parse(text))
    .package ?? []) {
    if (entry.version === undefined) continue;

    const name = pythonName(entry.name);

    versions.set(name, [...(versions.get(name) ?? []), entry.version]);
  }

  for (const found of versions.values())
    found.sort((a, b) => {
      const left = parseVersion(a, "pep440");
      const right = parseVersion(b, "pep440");

      return left === undefined || right === undefined
        ? 0
        : compareVersions(left, right);
    });

  return versions;
};

const uvLock = (text: string): Locked => {
  const packages = uvPackages(text);

  return (_directory, _depType, depName) =>
    packages.get(pythonName(depName))?.[0];
};

/**
 * Read a lockfile by its name, none for one it doesn't read. Throws when it
 * can't be parsed.
 */
export const read = (lockfile: string, text: string): Locked | undefined => {
  switch (lockfile.split("/").at(-1)) {
    case "bun.lock":
      return bunLock(text);
    case "pnpm-lock.yaml":
      return pnpmLock(text);
    case "package-lock.json":
      return packageLock(text);
    case "yarn.lock":
      return yarnLock(text);
    case "uv.lock":
      return uvLock(text);
    default:
      return undefined;
  }
};
