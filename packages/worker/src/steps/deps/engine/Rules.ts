/**
 * Upkeep's rule evaluation: which rules apply to a dependency, and the
 * settings it ends up with. Patterns follow Renovate's matchers, so a config
 * read from Renovate means the same here: exact names, globs and `/regex/`,
 * any positive pattern matching and every `!` exclusion holding.
 */
import { minimatch } from "minimatch";
import semver from "semver";
import * as Lockfiles from "./Lockfiles.ts";
import type {
  Dependency,
  Match,
  Policy,
  Settings,
  UpdateType,
} from "./Policy.ts";

const regexPattern = /^!?\/(?<source>.*)\/(?<flags>i?)$/;

/** A name spelt out, not a glob or a regex. */
const exactName = /^!?[\w.-]+$/;

/**
 * One pattern against one value, a `!` pattern holding when it doesn't match.
 * PyPI reads `Charset_Normalizer` and `charset-normalizer` as one name, so with
 * `python` an exact name matches every spelling of it. Renovate compares the
 * rule's spelling as written, which would let a package it names move.
 */
export const matchesPattern = (
  value: string,
  pattern: string,
  python = false,
) => {
  if (pattern === "*") return true;
  const regex = regexPattern.exec(pattern)?.groups;

  if (regex !== undefined) {
    const result = new RegExp(regex.source ?? "", regex.flags).test(value);

    return pattern.startsWith("!") ? !result : result;
  }

  return python && exactName.test(pattern)
    ? minimatch(Lockfiles.pythonName(value), Lockfiles.pythonName(pattern))
    : minimatch(value, pattern, { dot: true, nocase: true });
};

/**
 * A value against a list: false for an empty list, any positive pattern must
 * match when there are some, and every `!` pattern must hold.
 */
export const matchesPatterns = (
  value: string,
  patterns: ReadonlyArray<string>,
  python = false,
) => {
  if (patterns.length === 0) return false;

  const positive = patterns.filter((pattern) => !pattern.startsWith("!"));
  const negative = patterns.filter((pattern) => pattern.startsWith("!"));

  return (
    (positive.length === 0 ||
      positive.some((pattern) => matchesPattern(value, pattern, python))) &&
    negative.every((pattern) => matchesPattern(value, pattern, python))
  );
};

/** Renovate's categories for the managers Upkeep reads. */
const categories = new Map([
  ["npm", ["js"]],
  ["bun", ["js"]],
  ["github-actions", ["ci"]],
  ["git-submodules", ["git"]],
  ["dockerfile", ["docker"]],
  ["docker-compose", ["docker"]],
  ["gomod", ["golang"]],
  ["gradle", ["java"]],
  ["pip_requirements", ["python"]],
  ["pep621", ["python"]],
]);

export const managerCategories = (manager: string) =>
  categories.get(manager) ?? [];

/** What the matchers read besides the dependency itself. */
export interface Context {
  readonly repository?: string | undefined;
  readonly branch?: string | undefined;
  readonly updateType?: UpdateType | "lockFileMaintenance" | undefined;
}

/** Whether a version range or regex covers the version in use. */
const matchesCurrentVersion = (dependency: Dependency, pattern: string) => {
  // PEP 440's `==1.2.3` pin is that version
  const value =
    dependency.versioning === "pep440"
      ? dependency.currentValue.replace(/^===?\s*(?=[^,*]+$)/, "")
      : dependency.currentValue;

  if (regexPattern.test(pattern)) {
    const version = dependency.lockedVersion ?? value;

    return matchesPattern(version, pattern);
  }

  // An exact version matches when the range in use allows it
  if (semver.valid(pattern) !== null)
    return (
      semver.validRange(value) !== null && semver.satisfies(pattern, value)
    );

  const version = semver.valid(value) ?? dependency.lockedVersion;

  return (
    version !== undefined &&
    semver.valid(version) !== null &&
    semver.satisfies(version, pattern, { includePrerelease: true })
  );
};

/** Whether every matcher a rule gives holds; one with none always matches. */
export const matchesRule = (
  match: Match,
  dependency: Dependency,
  context: Context = {},
) => {
  const list = (
    patterns: ReadonlyArray<string> | undefined,
    values: ReadonlyArray<string | null | undefined>,
    python?: boolean,
  ) =>
    patterns === undefined ||
    values.some(
      (value) =>
        value !== undefined &&
        value !== null &&
        matchesPatterns(value, patterns, python),
    );

  return (
    list(match.repositories, [context.repository]) &&
    list(match.baseBranches, [context.branch]) &&
    list(match.categories, managerCategories(dependency.manager)) &&
    list(match.managers, [dependency.manager]) &&
    list(match.fileNames, [dependency.file, ...(dependency.lockFiles ?? [])]) &&
    list(match.datasources, [dependency.datasource]) &&
    list(
      match.packageNames,
      [dependency.packageName],
      dependency.datasource === "pypi",
    ) &&
    list(match.depNames, [dependency.depName]) &&
    list(match.depTypes, [dependency.depType]) &&
    (match.currentValue === undefined ||
      matchesPattern(dependency.currentValue, match.currentValue)) &&
    (match.currentVersion === undefined ||
      matchesCurrentVersion(dependency, match.currentVersion)) &&
    list(match.updateTypes, [context.updateType]) &&
    list(match.sourceUrls, [dependency.sourceUrl])
  );
};

/** Renovate's defaults for the settings Upkeep models. */
export const defaults: Settings = {
  enabled: true,
  automerge: false,
  ignoreUnstable: true,
  respectLatest: true,
  pinDigests: false,
  separateMajorMinor: true,
  separateMinorPatch: false,
  separateMultipleMajor: false,
  rangeStrategy: "auto",
};

/**
 * A dependency's settings: the defaults, the policy's, then each matching
 * rule in order. A rule naming a group without a slug resets the slug, as
 * Renovate does, so the later group wins.
 */
export const settingsFor = (
  policy: Policy,
  dependency: Dependency,
  context: Context = {},
): Settings => {
  let settings: Settings = { ...defaults, ...policy.settings };

  if (dependency.versioning !== undefined)
    settings = { ...settings, versioning: dependency.versioning };

  if (dependency.extractVersion !== undefined)
    settings = { ...settings, extractVersion: dependency.extractVersion };

  for (const rule of policy.rules) {
    if (rule.unsupported !== undefined && rule.unsupported.length > 0) continue;

    if (!matchesRule(rule.match, dependency, context)) continue;

    if (rule.set.groupName !== undefined && rule.set.groupSlug === undefined)
      settings = { ...settings, groupSlug: null };

    settings = { ...settings, ...rule.set };
  }

  if (matchesPatterns(dependency.depName, policy.ignoreDeps))
    settings = { ...settings, enabled: false };

  return settings;
};

/**
 * The policy's notes, with the ones its rules give where they could change
 * what's updated: that a rule never matches, or the settings it has that
 * aren't modelled, noted only when its other matchers find one of the
 * repository's dependencies. Update types are left out, as no update has
 * been found yet.
 */
export const notesFor = (
  policy: Policy,
  dependencies: ReadonlyArray<Dependency>,
  context: Context = {},
) => {
  const relevant = policy.rules.filter(
    (rule) =>
      ((rule.unsupported?.length ?? 0) > 0 ||
        (rule.unmodelled?.length ?? 0) > 0) &&
      dependencies.some((dependency) =>
        matchesRule(
          { ...rule.match, updateTypes: undefined },
          dependency,
          context,
        ),
      ),
  );

  const never = relevant.flatMap((rule) =>
    rule.unsupported === undefined ||
    rule.unsupported.length === 0 ||
    Object.keys(rule.set).length === 0
      ? []
      : [
          `a rule${rule.description === undefined ? "" : ` (${rule.description})`} uses ${rule.unsupported.join(", ")}, so it never matches`,
        ],
  );

  const counts = new Map<string, number>();

  for (const key of [
    ...policy.unmodelled,
    ...relevant.flatMap((rule) => rule.unmodelled ?? []),
  ])
    counts.set(key, (counts.get(key) ?? 0) + 1);

  return [
    ...policy.notes,
    ...never,
    ...(counts.size === 0
      ? []
      : [
          `not modelled: ${[...counts]
            .map(([key, count]) => (count > 1 ? `${key} (${count})` : key))
            .join(", ")}`,
        ]),
  ];
};
