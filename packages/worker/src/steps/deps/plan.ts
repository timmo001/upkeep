/**
 * Planning a repository's updates from a worktree of its default branch: read
 * the updater's config, find the dependencies, look up their releases through
 * the policy, and group what the updater would open. Also the owner of a
 * group and of lock file maintenance, and when maintenance is due. Lifted
 * from `pre-rebuild`'s deps job; the files come from the worktree, since a
 * git fetch doesn't count against the API's rate limit.
 */
import { Api, GitHub, GitHubHttpError } from "@timmo001/effect-gh";
import type { RepoSlug } from "@upkeep/api/ids";
import { StepFailed } from "@upkeep/api/steps";
import { Clock, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Host } from "./Host.ts";
import { Datasources } from "./engine/Datasources.ts";
import * as Managers from "./engine/Managers.ts";
import * as Planner from "./engine/Planner.ts";
import { type Dependency, DepsError, type Policy } from "./engine/Policy.ts";
import * as Rules from "./engine/Rules.ts";
import { type ReadFile, Updaters } from "./engine/Updaters.ts";
import { git } from "./shared.ts";

const missing = (cause: unknown) =>
  cause instanceof GitHubHttpError && cause.status === 404;

const forbidden = (cause: unknown) =>
  cause instanceof GitHubHttpError && cause.status === 403;

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

/** Read a file through the GitHub API, none when it isn't there. */
const readRemote = (repo: string, path: string, ref?: string) =>
  Api.text({
    endpoint: `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
    method: "GET",
    headers: { Accept: "application/vnd.github.raw+json" },
    query: ref === undefined ? {} : { ref },
  }).pipe(
    Effect.map(Option.some),
    Effect.catch((cause) =>
      missing(cause)
        ? Effect.succeed(Option.none<string>())
        : Effect.fail(
            new DepsError({
              message: `couldn't read ${repo}/${path}: ${messageOf(cause)}`,
              transient: false,
            }),
          ),
    ),
  );

const DependabotAlerts = Schema.Array(
  Schema.Struct({
    security_vulnerability: Schema.Struct({
      package: Schema.Struct({ ecosystem: Schema.String, name: Schema.String }),
      first_patched_version: Schema.NullOr(
        Schema.Struct({ identifier: Schema.String }),
      ),
    }),
  }),
);

/**
 * A repository's open Dependabot alerts, which Renovate fixes on GitHub. A
 * 403, from alerts being off or a token without the permission, leaves it
 * with none and a warning.
 */
const openAlerts = Effect.fnUntraced(function* (repo: string) {
  const host = yield* Host;

  return yield* Api.pages(
    {
      endpoint: `repos/${repo}/dependabot/alerts`,
      method: "GET",
      query: { state: "open", per_page: 100 },
    },
    DependabotAlerts,
  ).pipe(
    Effect.map((pages) =>
      pages
        .flat()
        .map(({ security_vulnerability: vulnerability }): Planner.Alert => ({
          ecosystem: vulnerability.package.ecosystem,
          packageName: vulnerability.package.name,
          firstPatchedVersion:
            vulnerability.first_patched_version?.identifier ?? undefined,
        })),
    ),
    Effect.catch((cause) =>
      forbidden(cause)
        ? host.log
            .warn(
              `${repo}: couldn't read Dependabot alerts, so no vulnerability fixes: ${messageOf(cause)}. Turn them on, and give the GitHub App read access to Dependabot alerts`,
            )
            .pipe(Effect.as<ReadonlyArray<Planner.Alert>>([]))
        : Effect.fail(
            new DepsError({
              message: `couldn't read ${repo}'s Dependabot alerts: ${messageOf(cause)}`,
            }),
          ),
    ),
  );
});

/** A dependency's identity in the log, such as `effect` or `aqua:jdx/hk`. */
export const describe = (update: Planner.Update) =>
  update.updateType === "replacement"
    ? `${update.dependency.depName} ${update.from} → ${update.newName ?? update.dependency.depName} ${update.to} (replacement)`
    : `${update.dependency.depName} ${update.from} → ${update.to} (${update.updateType}${update.lockfile ? ", lockfile" : ""}${update.vulnerable === true ? ", vulnerability fix" : ""})`;

/** Renovate's branch topic and commit message for lock file maintenance. */
export const maintenanceBranch = "lock-file-maintenance";
export const maintenanceSubject = "Lock file maintenance";

/** Lock file maintenance's owner, as for a group: the updater when it automerges. */
export const maintenanceOwner = (policy: Policy) =>
  policy.updaterRuns && policy.maintenance?.automerge === true
    ? policy.updater
    : "upkeep";

export interface Plan {
  readonly groups: ReadonlyArray<Planner.Group>;
  readonly policy: Policy;
  readonly updater: string;
}

const Listing = Schema.Struct({
  tree: Schema.Array(
    Schema.Struct({ path: Schema.String, type: Schema.String }),
  ),
  truncated: Schema.optionalKey(Schema.Boolean),
});

/**
 * Why a step that isn't `deps` leaves a repository to Renovate, or none when
 * Renovate is turned off or has no config there: the same reading of the
 * default branch that `deps` applies by. A config that can't be read for
 * certain counts as running; only a transient failure fails.
 */
export const leftToRenovate = Effect.fnUntraced(function* (
  step: string,
  repo: RepoSlug,
  branch: string,
) {
  const host = yield* Host;
  const updaters = yield* Updaters;
  const client = yield* host.github({ repo, use: "read" });

  const read: ReadFile = (from, file, ref) =>
    readRemote(from, file, ref).pipe(Effect.provideService(GitHub, client));

  return yield* Effect.gen(function* () {
    const listing = yield* Api.json(
      {
        endpoint: `repos/${repo}/git/trees/${branch}?recursive=1`,
        method: "GET",
      },
      Listing,
    ).pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError((error) => host.failure(step, error)),
    );

    const detected = updaters.detect(
      listing.tree.flatMap((entry) =>
        entry.type === "blob" ? [entry.path] : [],
      ),
    );

    if (Option.isNone(detected))
      return listing.truncated === true
        ? Option.some("GitHub cut its file list short, so Renovate may run")
        : Option.none<string>();

    const policy = yield* updaters.read(repo, detected.value, read);

    return policy.updaterRuns
      ? Option.some("Renovate updates it")
      : Option.none<string>();
  }).pipe(
    Effect.catch((error) =>
      error.transient === true
        ? Effect.fail(
            new StepFailed({
              step,
              message: `${repo}: ${error.message}`,
              transient: true,
            }),
          )
        : Effect.succeed(
            Option.some(
              `its Renovate config couldn't be read: ${error.message}`,
            ),
          ),
    ),
  );
}, Effect.provide(Updaters.layer));

/**
 * Plan one repository and log its groups. None when it has no updater
 * config. A config the engine can't read fails with the file named.
 */
export const planRepository = Effect.fnUntraced(function* (input: {
  readonly repo: RepoSlug;
  readonly branch: string;
  /** A worktree of the default branch. */
  readonly path: string;
}) {
  const { repo, branch } = input;
  const host = yield* Host;
  const updaters = yield* Updaters;
  const datasources = yield* Datasources;
  const gh = yield* GitHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const paths = (yield* git(input.path, ["ls-files", "-z"]))
    .split("\0")
    .filter((file) => file !== "");

  const readLocal = (file: string) =>
    Effect.gen(function* () {
      const target = path.join(input.path, file);

      return (yield* fs.exists(target))
        ? Option.some(yield* fs.readFileString(target))
        : Option.none<string>();
    }).pipe(
      Effect.mapError(
        (cause) =>
          new DepsError({
            message: `couldn't read ${repo}/${file}: ${cause.message}`,
          }),
      ),
    );

  // Presets from other repositories, or at a tag, still come from the API
  const read: ReadFile = (from, file, ref) =>
    from === repo && ref === undefined
      ? readLocal(file)
      : readRemote(from, file, ref).pipe(Effect.provideService(GitHub, gh));

  const detected = updaters.detect(paths);

  if (Option.isNone(detected)) return Option.none<Plan>();

  const updaterPolicy = yield* updaters.read(repo, detected.value, read);

  const alerts =
    updaterPolicy.vulnerabilityAlerts === undefined
      ? []
      : yield* openAlerts(repo).pipe(Effect.provideService(GitHub, gh));

  const policy: Policy = {
    ...updaterPolicy,
    vulnerabilities: Planner.vulnerabilities(alerts),
  };

  const files = new Map<string, string>();

  for (const file of Managers.wanted(policy, paths)) {
    const text = yield* readLocal(file);

    if (Option.isSome(text)) files.set(file, text.value);
  }

  // Submodule commits, which the tree records as gitlinks
  const gitlinks = new Map(
    (yield* git(input.path, ["ls-files", "--stage", "-z"]))
      .split("\0")
      .flatMap((entry) => {
        const link = /^160000 (?<sha>[a-f\d]{40}) \d\t(?<file>.+)$/.exec(
          entry,
        )?.groups;

        return link?.sha === undefined || link.file === undefined
          ? []
          : [[link.file, link.sha] as const];
      }),
  );

  const extraction = yield* Managers.extract(policy, files, gitlinks);

  const now = yield* Clock.currentTimeMillis;
  const updates: Array<Planner.Update> = [];
  // Each dependency with the source URL its lookup found, which rules match
  const found: Array<Dependency> = [];
  // Dependencies left out, by why
  const unread = new Map<string, Set<string>>();

  const leaveOut = (why: string, dependency: Dependency) =>
    unread.set(why, (unread.get(why) ?? new Set()).add(dependency.depName));

  // A rate limit would hit every lookup after it, so it stops the plan
  const transients: Array<DepsError> = [];

  yield* Effect.forEach(
    extraction.dependencies,
    (dependency) =>
      dependency.datasource === "local"
        ? Effect.sync(() => found.push(dependency))
        : datasources.lookup(dependency, policy.customDatasources).pipe(
            Effect.map((releases) => {
              found.push(
                dependency.sourceUrl === undefined &&
                  releases.sourceUrl !== undefined
                  ? { ...dependency, sourceUrl: releases.sourceUrl }
                  : dependency,
              );
              updates.push(
                ...Planner.updatesFor(policy, dependency, releases, now, repo)
                  .updates,
              );
            }),
            Effect.catch((error) =>
              Effect.sync(() => {
                found.push(dependency);

                if (error.transient === true) transients.push(error);

                leaveOut(error.message, dependency);
              }),
            ),
          ),
    { concurrency: 8, discard: true },
  );

  const [transient] = transients;

  if (transient !== undefined) return yield* transient;

  const notes = [
    ...Rules.notesFor(policy, found, { repository: repo, branch }),
    ...extraction.notes,
  ];

  const groups = Planner.group(policy, updates);

  yield* host.log.info(
    `${repo}: ${detected.value.adapter.name} (${detected.value.file}), ${extraction.dependencies.length} dependencies in ${files.size} files, ${groups.length} ${groups.length === 1 ? "group" : "groups"}`,
  );

  for (const group of groups) {
    const lines = [...new Set(group.updates.map(describe))];

    yield* host.log.info(
      `${repo}: renovate/${group.branch} "${group.name}", owner ${group.owner}\n${lines.map((line) => `  ${line}`).join("\n")}`,
    );
  }

  if (policy.maintenance !== undefined)
    yield* host.log.info(
      `${repo}: renovate/${maintenanceBranch} "${maintenanceSubject}", every ${policy.maintenance.everyDays} ${policy.maintenance.everyDays === 1 ? "day" : "days"}, owner ${maintenanceOwner(policy)}`,
    );

  for (const note of notes) yield* host.log.info(`${repo}: note: ${note}`);

  for (const [why, names] of unread)
    yield* host.log.warn(
      `${repo}: left out, ${why}: ${[...names].toSorted().join(", ")}`,
    );

  return Option.some<Plan>({
    groups,
    policy,
    updater: detected.value.adapter.name,
  });
});

const day = 24 * 60 * 60 * 1000;

/**
 * Whether lock file maintenance is due: no maintenance commit, Renovate's or
 * Upkeep's, landed within its schedule's period. A run every few hours
 * shouldn't push it off by one, so a quarter of a day's slack counts as due.
 */
export const maintenanceDue = Effect.fnUntraced(function* (
  path: string,
  everyDays: number,
) {
  const last = (yield* git(path, [
    "log",
    "-1",
    "--format=%ct",
    "-i",
    `--grep=${maintenanceSubject}`,
  ])).trim();

  if (last === "") return true;

  const now = yield* Clock.currentTimeMillis;

  return now - Number(last) * 1000 >= everyDays * day - day / 4;
});
