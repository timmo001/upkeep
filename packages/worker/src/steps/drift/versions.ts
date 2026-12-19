/**
 * Which release of a tool is the newest: the highest version among the tags
 * matching a pattern, and whether one release is newer than the one last
 * reviewed, over `@upkeep/api/versions`.
 */
import { compareVersions, type Version, versionOf } from "@upkeep/api/versions";
import { Option } from "effect";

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
