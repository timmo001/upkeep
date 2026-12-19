/**
 * Which release of a tool is the newest, a pure module lifted from the old
 * drift job: the highest version among the tags matching a pattern, and
 * whether one release is newer than the one last reviewed. Versions are
 * `x.y.z` or `x.y` (Home Assistant's frontend), with an optional prerelease
 * after them, such as `-rc.2`.
 */
import { Option } from "effect";

/** `x.y.z`, or `x.y` for tools such as Home Assistant's frontend. */
const stableVersion = /(\d+)\.(\d+)(?:\.(\d+))?$/;

/** A version with an optional prerelease after it, such as `-rc.2`. */
const anyVersion =
  /(\d+)\.(\d+)(?:\.(\d+))?(?:-?([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

export interface Version {
  readonly tag: string;
  readonly parts: ReadonlyArray<number>;
  readonly prerelease: string | undefined;
}

/** A tag as a version, or none when it has no version in it. */
export const versionOf = (tag: string, prereleases: boolean) => {
  const found = (prereleases ? anyVersion : stableVersion).exec(tag);

  return found === null
    ? Option.none<Version>()
    : Option.some<Version>({
        tag,
        parts: found
          .slice(1, 4)
          .filter((part) => part !== undefined)
          .map(Number),
        prerelease: found[4],
      });
};

/** Positive when `a` is the newer. */
export const compareVersions = (a: Version, b: Version) => {
  // A missing part counts as 0, so `1.2` sorts with `1.2.0`
  const parts = Array.from(
    { length: Math.max(a.parts.length, b.parts.length) },
    (_, index) => (a.parts[index] ?? 0) - (b.parts[index] ?? 0),
  ).reduce((order, part) => order || part, 0);

  if (parts !== 0) return parts;

  // A prerelease comes before its stable version
  if (a.prerelease === undefined || b.prerelease === undefined)
    return (
      Number(a.prerelease === undefined) - Number(b.prerelease === undefined)
    );

  // Natural order, so rc10 follows rc9
  return a.prerelease.localeCompare(b.prerelease, "en", { numeric: true });
};

/**
 * The highest version among the tags matching a pattern. Prereleases are
 * skipped unless included, when one is newer than the stable version before
 * it and older than its own. A pattern that isn't valid matches nothing.
 */
export const newestTag = (
  tags: ReadonlyArray<string>,
  pattern: string,
  prereleases = false,
) => {
  const matcher = Option.liftThrowable(() => new RegExp(pattern))();

  if (Option.isNone(matcher)) return undefined;

  return tags
    .flatMap((tag) =>
      matcher.value.test(tag)
        ? Option.toArray(versionOf(tag, prereleases))
        : [],
    )
    .reduce<Version | undefined>(
      (newest, version) =>
        newest && compareVersions(newest, version) >= 0 ? newest : version,
      undefined,
    )?.tag;
};

/**
 * Whether `latest` is a release past `reviewed`. Two tags that both read as
 * versions compare as versions, so a release taken back never counts; any
 * others count when they differ.
 */
export const isNewer = (latest: string, reviewed: string) => {
  const now = versionOf(latest, true);
  const was = versionOf(reviewed, true);

  return Option.isSome(now) && Option.isSome(was)
    ? compareVersions(now.value, was.value) > 0
    : latest !== reviewed;
};
