/**
 * The shapes the `releases` step reads and writes, lifted from the old
 * Domain and settings: how much a change matters (`Impact`), one net change
 * since a release (`ReleaseFact`, `ReleaseFinding`), and the step's section of
 * the worker's config (`ReleasesConfig`), which says how each repository is
 * read for `mode: "unreleased"`. They live here because only this step uses
 * them.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";

/** How much a change matters to whoever uses a release, from nothing to a major version. */
export const Impact = Schema.Literals(["none", "patch", "minor", "major"]);

export type Impact = typeof Impact.Type;

/** What a dependency is for in what ships. */
export const DependencyRole = Schema.Literals([
  "runtime",
  "peer",
  "development",
  "build",
  "unknown",
]);

export type DependencyRole = typeof DependencyRole.Type;

/**
 * One net change since a repository's last stable release, read from Git: a
 * file, a dependency, package metadata, a submodule pin or a checksum. Its
 * `id` hashes what changed, not when it was read.
 */
export const ReleaseFact = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals([
    "file",
    "dependency",
    "metadata",
    "submodule",
    "commit",
    "checksum",
  ]),
  path: Schema.String,
  /** The old path of a renamed file. */
  previousPath: Schema.NullOr(Schema.String),
  changeType: Schema.Literals(["added", "modified", "deleted", "renamed"]),
  /** The old object or dependency value. */
  before: Schema.NullOr(Schema.String),
  /** The new object or dependency value. */
  after: Schema.NullOr(Schema.String),
  dependency: Schema.NullOr(Schema.String),
  role: Schema.NullOr(DependencyRole),
  /** The submodule it's in, for a change in one. */
  submodule: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
  /** The subjects of the commits whose content is still in it. */
  subjects: Schema.optionalKey(Schema.Array(Schema.String)),
  detail: Schema.String,
  /** Lines added and removed, or null for a binary file. */
  changedLines: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  /** Whether everything needed to classify it was read. */
  complete: Schema.Boolean,
  /** Where to see it, for a change in a submodule's upstream. */
  evidenceUrl: Schema.optionalKey(Schema.String),
});

export type ReleaseFact = typeof ReleaseFact.Type;

/** A change with the impact its policy gives it. */
export const ReleaseFinding = Schema.Struct({
  ...ReleaseFact.fields,
  /** The policy's impact, from the first rule that matched. */
  automaticImpact: Impact,
  impact: Impact,
  /** Why the policy gave it that impact. */
  reason: Schema.String,
  reviewed: Schema.Boolean,
});

export type ReleaseFinding = typeof ReleaseFinding.Type;

/** A commit since the last stable release, or in a submodule's upstream. */
export const ReleaseCommit = Schema.Struct({
  id: Schema.String,
  subject: Schema.String,
  /** When it was committed, in ISO format. */
  date: Schema.String,
  submodule: Schema.NullOr(Schema.String),
  url: Schema.optionalKey(Schema.String),
});

export type ReleaseCommit = typeof ReleaseCommit.Type;

/** How a repository numbers its releases. */
export const Versioning = Schema.Literals([
  "semver",
  "calver",
  "fork",
  "fork-base-js",
]);

export type Versioning = typeof Versioning.Type;

export const Fork = Schema.Struct({
  upstream: Schema.String,
  suffix: Schema.String,
});

export type Fork = typeof Fork.Type;

/**
 * A rule that sets the impact of the changes it matches, ahead of the
 * policy's own. Fields are ANDed, the values in one ORed.
 */
export const ReleaseRule = Schema.Struct({
  /** Globs of repository paths, matching a renamed file's old path too. */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  changeTypes: Schema.optionalKey(
    Schema.Array(Schema.Literals(["added", "modified", "deleted", "renamed"])),
  ),
  /** Dependency names, exactly. */
  dependencies: Schema.optionalKey(Schema.Array(Schema.String)),
  roles: Schema.optionalKey(Schema.Array(DependencyRole)),
  /** Submodule paths. */
  submodules: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Regular expressions for the subjects of the commits behind a change. */
  subjects: Schema.optionalKey(Schema.Array(Schema.String)),
  impact: Impact,
  reason: Schema.String,
});

export type ReleaseRule = typeof ReleaseRule.Type;

/** How the `unreleased` mode reads one repository. */
export const ReleaseRepo = Schema.Struct({
  /** The branch to compare with its last stable release; the default branch by default. */
  branch: Schema.optionalKey(Schema.String),
  /** What counts as shipped: `application` by default. */
  policy: Schema.optionalKey(
    Schema.Literals(["application", "oxlint-rules", "system-bridge"]),
  ),
  /** How releases are numbered: `semver` by default. */
  versioning: Schema.optionalKey(Versioning),
  /** For `fork` and `fork-base-js`: the upstream and the suffix the fork's own releases count under. */
  fork: Schema.optionalKey(
    Schema.Struct({
      upstream: Schema.String.check(
        Schema.isPattern(
          /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/,
        ),
      ),
      suffix: Schema.String.check(
        Schema.isPattern(/^(?![0-9]+$)[0-9A-Za-z-]+$/),
      ),
    }),
  ),
  /** Changed lines of shipped source above which a release is suggested as minor; off without it. */
  sourceMinorThreshold: Schema.optionalKey(Schema.Finite),
  /** Globs left out of that count. */
  sourceExcludes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Rules applied before the policy's own, the first match winning. */
  overrides: Schema.optionalKey(Schema.Array(ReleaseRule)),
}).check(
  Schema.makeFilter((repo) =>
    (repo.versioning === "fork" || repo.versioning === "fork-base-js") &&
    repo.fork === undefined
      ? `versioning ${repo.versioning} needs fork.upstream and fork.suffix`
      : undefined,
  ),
);

export type ReleaseRepo = typeof ReleaseRepo.Type;

export const sectionKey = "releases";

/** The `releases` step's section of the worker's config: the repositories `mode: "unreleased"` reads. */
export const ReleasesConfig = Schema.Struct({
  repos: Schema.Record(RepoSlug, ReleaseRepo).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});

export type ReleasesConfig = typeof ReleasesConfig.Type;
