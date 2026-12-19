/**
 * Editing a consumer's pins to a release: pure functions over a file's text.
 * A workflow pin moves to the release's commit with its tag as a comment, and
 * a `package.json` dependency keeps its `^` or `~` (an exact pin stays exact)
 * and changes only when it's a version, not a workspace, path or git spec.
 * Either moves only when it's behind the release, never back, so a run for an
 * older release landing after a newer one's leaves a consumer where it is.
 */
import { Data } from "effect";
import semver from "semver";

/** What a release changes in a consumer. */
export type Edit = Data.TaggedEnum<{
  /** Workflow and action pins of a released repository, in `.github/`. */
  Pins: { readonly repo: string; readonly sha: string; readonly tag: string };
  /** A dependency on a package it publishes, in each `package.json`. */
  Dependency: { readonly name: string; readonly version: string };
}>;

export const Edit = Data.taggedEnum<Edit>();

const escape = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

/** An exact version: major.minor.patch with any prerelease and build, and nothing else a range could say. */
const exact = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`;

/** A workflow's `uses:` of a repository: the action itself at its root, or a workflow or action inside its `.github/`. */
const pinPattern = (repo: string) =>
  String.raw`(?<![\w./-])(${escape(repo)}(?:/\.github/(?:workflows|actions)/[^@\s]+)?)@[0-9a-f]{40}(?: *#[ \t]*([^\n]*))?`;

/**
 * Whether a consumer at `current` is behind `target`, so a bump moves it.
 * Versions are read loosely, so a tag such as `v1.2.0` or `pkg@1.2.0`
 * compares too. A target that isn't a version is never moved to, and a
 * current one that isn't is behind, as there is nothing to say it's ahead.
 */
export const behind = (current: string, target: string) => {
  const to = semver.parse(target, { loose: true }) ?? semver.coerce(target);

  if (to === null) return false;

  const from = semver.parse(current, { loose: true }) ?? semver.coerce(current);

  return from === null || semver.lt(from, to);
};

/** A file's text with an edit applied. */
export const rewrite = (edit: Edit, text: string) =>
  Edit.$match(edit, {
    Pins: ({ repo, sha, tag }) =>
      text.replace(
        new RegExp(pinPattern(repo), "g"),
        (pin, uses: string, pinned: string | undefined) =>
          pinned === undefined || behind(pinned.trim(), tag)
            ? `${uses}@${sha} # ${tag}`
            : pin,
      ),
    // Only a single exact version, with its `^` or `~`: a range or an x-range names more than one, and narrowing it to the release would lower what it allows
    Dependency: ({ name, version }) =>
      text.replace(
        new RegExp(
          String.raw`("${escape(name)}"\s*:\s*")([~^]?)(${exact})(")`,
          "g",
        ),
        (entry, key: string, range: string, pinned: string, quote: string) =>
          behind(pinned, version) ? `${key}${range}${version}${quote}` : entry,
      ),
  });

/**
 * The versions a file depends on a package at, before `rewrite` moves them,
 * without their `^` or `~`. Workspace, path and git specs, ranges and
 * x-ranges aren't single versions.
 */
export const currentVersions = (name: string, text: string) =>
  [
    ...text.matchAll(
      new RegExp(String.raw`"${escape(name)}"\s*:\s*"[~^]?(${exact})"`, "g"),
    ),
  ].flatMap((match) => match[1] ?? []);

/** The tags a file's workflow pins of a repository carry, as their comments. */
export const pinnedTags = (repo: string, text: string) =>
  [...text.matchAll(new RegExp(pinPattern(repo), "g"))].map(
    (match) => match[2]?.trim() ?? "",
  );

/** Whether an edit can change a file, by its path in the repository. */
export const appliesTo = (edit: Edit, file: string) =>
  Edit.$match(edit, {
    Pins: () => /^\.github\/.+\.ya?ml$/.test(file),
    Dependency: () =>
      /(?:^|\/)package\.json$/.test(file) && !file.includes("node_modules/"),
  });

/** How a commit names the change. */
export const describe = (edit: Edit) =>
  Edit.$match(edit, {
    Pins: ({ repo, tag }) => `${repo} to ${tag}`,
    Dependency: ({ name, version }) => `${name} to ${version}`,
  });
