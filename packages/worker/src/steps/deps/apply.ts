/**
 * Applying one group of updates, or lock file maintenance, in a worktree: edit
 * the files (a submodule is checked out and moved to its new commit instead),
 * refresh the lockfiles, regenerate what the repository generates,
 * commit, then run the checks and the regression check (when the rules say
 * it's needed and the repository opts in) at that commit. A group that fails
 * a check, or needs a regression check with nothing to run it, is reset and
 * kept, with why, for the agent step. With no check at all, and a `checks`
 * setting that isn't explicitly empty, it is kept and held for you instead.
 * Nothing here pushes.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Output, type StepContext } from "@upkeep/api/steps";
import { Effect, FileSystem, Option, Path } from "effect";
import { stoppedAt } from "../../agents/run/Checks.ts";
import type { Checkouts } from "../../checkouts/Checkouts.ts";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import type { DepsConfig, RepoSettings } from "./config.ts";
import { Datasources } from "./engine/Datasources.ts";
import * as Applier from "./engine/Applier.ts";
import * as Lockfiles from "./engine/Lockfiles.ts";
import * as Managers from "./engine/Managers.ts";
import type * as Planner from "./engine/Planner.ts";
import type { Policy } from "./engine/Policy.ts";
import { settingsFor } from "./engine/Rules.ts";
import { Host } from "./Host.ts";
import * as Lock from "./lock.ts";
import { ruledOut } from "./peers.ts";
import { maintenanceSubject, describe } from "./plan.ts";
import * as Regression from "./regression.ts";
import {
  commandsFor,
  git,
  headOf,
  limitFor,
  miseTasks,
  resetTo,
  run,
  runChecks,
} from "./shared.ts";

/** What applying a group came to. */
export type Applied =
  | { readonly kind: "Committed" }
  | { readonly kind: "Unchanged" }
  | { readonly kind: "Kept"; readonly reason: string };

const kept = (reason: string): Applied => ({ kind: "Kept", reason });

/** Where an update's release notes and changes are without reading them, when its versions are a GitHub repository's tags. */
export const tagLinks = (update: Planner.Update) => {
  const source = update.dependency.sourceUrl ?? "";
  const { datasource, manager, currentDigest } = update.dependency;

  // A submodule's `from` can be its commit's day, which no tag is named
  const from =
    manager === "git-submodules" ? (currentDigest ?? update.from) : update.from;

  if (
    !source.startsWith("https://github.com/") ||
    (datasource !== "github-releases" && datasource !== "github-tags")
  )
    return {};

  return {
    notes:
      datasource === "github-releases"
        ? `${source}/releases/tag/${update.to}`
        : undefined,
    compare: `${source}/compare/${from}...${update.to}`,
  };
};

/**
 * A group's regression verdict: each update goes by its type, and only one
 * its type can't settle has its release notes read; the most severe verdict
 * across the group wins. Unclear is checked.
 */
const regressionFor = Effect.fnUntraced(function* (
  repo: string,
  group: Planner.Group,
) {
  const host = yield* Host;
  const datasources = yield* Datasources;

  const decided = yield* Effect.forEach(
    group.updates,
    Effect.fnUntraced(function* (update) {
      const name = update.newName ?? update.dependency.depName;
      const against = `${name} ${update.to}`;

      if (update.updateType === "replacement")
        return {
          against,
          verdict: "unclear",
          why: `it replaces ${update.dependency.depName} with ${name}`,
        } satisfies Regression.Decided & { readonly against: string };

      const change = {
        updateType: update.updateType,
        from: update.from,
        to: update.to,
        lockfile: update.lockfile,
      };

      const links = tagLinks(update);
      const byType = Regression.decide(change);

      if (byType.verdict !== "unclear") return { against, ...links, ...byType };

      const notes = yield* datasources
        .notes(update.dependency, update.from, update.to)
        .pipe(
          Effect.catch((error) =>
            host.log
              .warn(
                `${repo}: couldn't read the release notes of ${against}: ${error.message}`,
              )
              .pipe(Effect.as(undefined)),
          ),
        );

      return {
        against,
        notes: notes?.url ?? links.notes,
        compare: notes?.compare ?? links.compare,
        ...Regression.decide({ ...change, notes: notes?.text }),
      };
    }),
    { concurrency: 4 },
  );

  const worst = Regression.worst(decided);

  return decided.find((item) => item.verdict === worst?.verdict);
});

/** The commands changed since a commit and staged, as a repository's file names. */
const changedFiles = Effect.fnUntraced(function* (path: string) {
  yield* git(path, ["add", "-A"]);

  const changed = yield* git(path, [
    "diff",
    "--cached",
    "--name-only",
    "--ignore-submodules=none",
  ]);

  return changed.split("\n").filter((file) => file !== "");
});

/** Rebuilds committed files from the dependencies, when the repository says how. */
const generate = Effect.fnUntraced(function* (
  repo: string,
  path: string,
  config: RepoSettings,
) {
  const commands = config.generate[repo];

  if (commands === undefined || commands.length === 0) return;

  const host = yield* Host;
  const limit = limitFor(config, repo);

  for (const command of commands)
    yield* run(path, "sh", ["-c", command]).pipe(
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () =>
          Effect.fail(
            new Git.GitFailed({
              command,
              exitCode: -1,
              message: stoppedAt(limit),
            }),
          ),
      }),
    );

  yield* host.log.info(`${repo}: ${commands.join(", ")} ran`);
});

interface Regressing {
  readonly against: string;
  readonly why: string;
  readonly notes?: string | undefined;
  readonly compare?: string | undefined;
}

/** Why a change to a repository with nothing to check it by is left unpushed. */
export const noCheck = "it has no check or build task, so it isn't pushed";

/**
 * Says in Decisions that nothing is pushed to a repository for want of a
 * check, instead of an agent that couldn't check the change either. It's said
 * once while an item waits, and again after that one is settled: the output is
 * returned only to the run that held it.
 */
export const holdUnchecked = Effect.fnUntraced(function* (
  repo: RepoSlug,
  context: StepContext,
) {
  if (context.hold) return Option.none<Output>();

  const held = yield* Held;
  const title = `${repo} has no check, so Upkeep pushes nothing to it`;
  const summary = `Upkeep had an update for ${repo}, which has no check or build task to try it by, so it wasn't pushed and no agent was started. Give it a \`check\` task in \`mise.toml\`, or set its \`checks\` to \`[]\` in the worker's config to push unchecked.`;

  const waiting = (yield* held.list({
    kinds: ["output"],
    states: ["open"],
  })).find((each) => each.title === title);

  const item =
    waiting ??
    (yield* held.hold({
      kind: "output",
      coordinator: context.coordinator,
      title,
      summary,
      choices: [],
      about: { run: context.run, repo },
    }));

  return item.about.run === context.run
    ? Option.some(Output.cases.Held.make({ held: item.id, title, summary }))
    : Option.none<Output>();
});

/**
 * The checks and regression check of a change committed in a worktree, run at
 * the commit it made. Returns the reason it can't land, or none when it can.
 * With no check there is nothing to push by, unless the `checks` setting is
 * explicitly empty.
 */
const verify = Effect.fnUntraced(function* (input: {
  readonly repo: string;
  readonly worktree: Worktree;
  readonly config: RepoSettings;
  readonly regression: Option.Option<Regressing>;
}) {
  const host = yield* Host;
  const { repo, worktree, config } = input;

  const commands = yield* commandsFor(config.checks[repo], worktree.path);

  if (commands.length === 0) {
    if (config.checks[repo] === undefined) return Option.some(noCheck);

    yield* host.log.warn(
      `${repo}: its checks setting is empty, so nothing ran before the push`,
    );
  }

  const limit = limitFor(config, repo);
  const checked = yield* runChecks(worktree, commands, limit);

  if (!checked.passed) return Option.some(`checks failed: ${checked.why}`);

  if (commands.length > 0)
    yield* host.log.info(`${repo}: ${commands.join(", ")} passed`);

  if (Option.isNone(input.regression)) return Option.none<string>();

  const needed = input.regression.value;
  const setting = config.regression[repo];
  const tasks = yield* miseTasks(worktree.path);
  const regression = Regression.commands(setting, tasks);

  if (regression === undefined) return Option.none<string>();

  const links = { notes: needed.notes, compare: needed.compare };

  if (regression.length === 0) {
    yield* host.log.warn(
      `${repo}: ${Regression.line({ ...needed, outcome: "so it is left, unpushed, for an agent to apply and check", ...links })}`,
    );

    return Option.some(Regression.needsCheck);
  }

  const ran = yield* runChecks(worktree, regression, limit, "test");

  if (!ran.passed) {
    yield* host.log.warn(
      `${repo}: ${Regression.line({ ...needed, outcome: `and ${ran.command} failed`, ...links })}`,
    );

    return Option.some(`regression check failed: ${ran.why}`);
  }

  yield* host.log.info(
    `${repo}: ran a regression check against ${needed.against}, as ${needed.why}: ${regression.join(", ")} passed`,
  );

  return Option.none<string>();
});

/**
 * Lands a change a worktree has edited: regenerates what the repository
 * generates, commits, then runs the checks at the commit, so they key to the
 * commit that will be pushed and never to the base. Workflows alone only
 * change CI, which checks them once they're pushed. A change that fails is
 * left committed for the caller to reset to its mark.
 */
export const land = Effect.fnUntraced(function* (input: {
  readonly repo: string;
  readonly worktree: Worktree;
  readonly config: RepoSettings;
  readonly changed: ReadonlyArray<string>;
  readonly regression: Option.Option<Regressing>;
  readonly checkouts: Checkouts["Service"];
  readonly message: string;
  readonly run: StepContext["run"];
}) {
  const { repo, worktree, config } = input;

  const workflowsOnly = input.changed.every((file) =>
    file.startsWith(".github/"),
  );

  if (!workflowsOnly) yield* generate(repo, worktree.path, config);

  const sha = yield* input.checkouts.commit(worktree, {
    message: input.message,
    run: input.run,
  });

  if (Option.isNone(sha)) return { kind: "Unchanged" } satisfies Applied;

  if (workflowsOnly) return { kind: "Committed" } satisfies Applied;

  const reason = yield* verify({
    repo,
    worktree,
    config,
    regression: input.regression,
  });

  return Option.isSome(reason)
    ? kept(reason.value)
    : ({ kind: "Committed" } satisfies Applied);
});

/**
 * A refused Python file, and the files that could break from moving without it:
 * those moving one of its packages, and those locked with it.
 */
const heldBack = Effect.fnUntraced(function* (
  directory: string,
  updates: ReadonlyArray<Planner.Update>,
  refused: ReadonlyArray<string>,
) {
  const held = new Set(refused);

  if (held.size === 0) return held;

  const locks = yield* Lock.uvLocks(directory);

  const locked = (file: string) =>
    /(^|\/)pyproject\.toml$/.test(file) ? locks(file) : [];

  const name = ({ dependency }: Planner.Update) =>
    Lockfiles.pythonName(dependency.depName);

  for (let size = 0; size < held.size;) {
    size = held.size;

    const taken = updates.filter((update) => held.has(update.dependency.file));
    const names = new Set(taken.map(name));

    const shared = new Set(
      taken.flatMap((update) => locked(update.dependency.file)),
    );

    for (const update of updates)
      if (
        names.has(name(update)) ||
        locked(update.dependency.file).some((lock) => shared.has(lock))
      )
        held.add(update.dependency.file);
  }

  return held;
});

/** Why a uv.lock stays as it was: what `change` would do to what's held. */
const leftAsItWas = (
  lockfile: string,
  change: string,
  moved: ReadonlyArray<Lock.Moved>,
) =>
  `${lockfile} is left as it was: ${change} would move ${moved.map(({ name, from, to }) => `${name}, which is held, from ${from} to ${to}`).join(", and ")}`;

/**
 * Each uv.lock these updates lock again, as it is now, with what's held in it
 * apart from the packages they update themselves.
 */
const lockedBefore = Effect.fnUntraced(function* (
  policy: Policy,
  repo: string,
  directory: string,
  updates: ReadonlyArray<Planner.Update>,
) {
  const python = updates.filter(({ dependency }) =>
    /(^|\/)pyproject\.toml$/.test(dependency.file),
  );

  if (python.length === 0) return [];

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tracked = (yield* git(directory, ["ls-files", "-z"])).split("\0");
  const locksOf = yield* Lock.uvLocks(directory);

  return yield* Effect.forEach(
    new Set(python.flatMap(({ dependency }) => locksOf(dependency.file))),
    Effect.fnUntraced(function* (lockfile) {
      const held = yield* heldIn(
        policy,
        repo,
        directory,
        lockfile,
        manifestsOf(tracked, locksOf, lockfile),
      );

      for (const { dependency } of python)
        if (
          dependency.depType !== "build-system.requires" &&
          locksOf(dependency.file).includes(lockfile)
        )
          held.delete(Lockfiles.pythonName(dependency.depName));

      const before = yield* fs.readFileString(path.join(directory, lockfile));

      return { lockfile, held, before };
    }),
  );
});

/**
 * Apply one group in a worktree: its edits, the lockfiles, the checks, and a
 * commit `Update <group name>`. A group that can't land is reset, so the next
 * starts from the tip, and returned as kept with why.
 */
export const applyGroup = Effect.fnUntraced(function* (input: {
  readonly repo: string;
  readonly worktree: Worktree;
  readonly group: Planner.Group;
  readonly policy: Policy;
  readonly config: DepsConfig;
  readonly context: StepContext;
  readonly mise: boolean;
  readonly checkouts: Checkouts["Service"];
}) {
  const { repo, worktree, group, mise } = input;
  const { path } = worktree;
  const host = yield* Host;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const mark = yield* headOf(path);

  const keep = (reason: string) =>
    resetTo(path, mark).pipe(
      // A move that failed left none checked out, and the next group needs them
      Effect.andThen(input.checkouts.checkoutSubmodules(worktree)),
      Effect.andThen(
        host.log.warn(`${repo}: renovate/${group.branch} kept: ${reason}`),
      ),
      Effect.as(kept(reason)),
    );

  const body = Effect.gen(function* () {
    const ruled = yield* ruledOut(path, group.updates);

    for (const { update, by, range } of ruled)
      yield* host.log.warn(
        `${repo}: renovate/${group.branch} leaves out ${update.dependency.depName} ${update.to}: ${by} asks for ${update.dependency.depName} ${range}`,
      );

    const out = new Set(ruled.map(({ update }) => update));
    const updates = group.updates.filter((update) => !out.has(update));

    if (updates.length === 0) return { kind: "Unchanged" } satisfies Applied;

    // A submodule moves to a commit; nothing in `.gitmodules` changes
    const moves = new Map<string, string>();

    const direct = updates.filter(
      (update) => update.dependency.manager !== "git-submodules",
    );

    for (const update of updates) {
      if (update.dependency.manager !== "git-submodules") continue;

      if (update.digest === undefined)
        return yield* keep(
          `${update.dependency.depName} has no commit to move to`,
        );

      moves.set(update.dependency.depName, update.digest);
    }

    if (moves.size > 0) {
      yield* input.checkouts.submodules(worktree, moves);
      // A submodule may be part of the workspace, so what's installed is checked against it
      yield* input.checkouts.install(worktree);
    }

    const files = new Set(direct.map((update) => update.dependency.file));

    const edits = new Map<string, string>();
    // Python files an update can't be written into, with why
    const refused = new Map<string, string>();

    for (const file of files) {
      let text = yield* fs.readFileString(paths.join(path, file));

      for (const update of direct) {
        if (update.dependency.file !== file) continue;

        const edit = Applier.apply(update, text);

        if (Applier.Edit.$is("Unsupported")(edit)) {
          const reason = `${update.dependency.depName} in ${file}: ${edit.reason}`;

          if (paths.basename(file) !== "pyproject.toml")
            return yield* keep(reason);

          refused.set(file, reason);

          break;
        }

        text = edit.text;
      }

      edits.set(file, text);
    }

    const held = yield* heldBack(path, direct, [...refused.keys()]);

    const applied = direct.filter(
      (update) => !held.has(update.dependency.file),
    );

    const reasons = [...refused.values()].join("; ");

    if (refused.size > 0) {
      if (applied.length === 0 && moves.size === 0) return yield* keep(reasons);

      yield* host.log.warn(
        `${repo}: renovate/${group.branch} leaves out ${[...held].join(", ")}: ${reasons}`,
      );
    }

    const moving: Planner.Group = {
      ...group,
      updates: updates.filter((update) => !held.has(update.dependency.file)),
    };

    // Read before the edits, so what's held is as the branch declares it
    const locks = yield* lockedBefore(input.policy, repo, path, moving.updates);

    for (const [file, text] of edits)
      if (!held.has(file))
        yield* fs.writeFileString(paths.join(path, file), text);

    // An update within its range moves the lockfile alone
    for (const update of applied) {
      const lockfile = update.dependency.lockFiles?.[0];

      if (!update.lockfile || lockfile === undefined) continue;

      yield* Lock.updateLocked(
        path,
        update.dependency.file,
        lockfile,
        { name: update.dependency.packageName, version: update.to },
        mise,
      );
    }

    const edited = (yield* git(path, [
      "diff",
      "--name-only",
      "--ignore-submodules=all",
    ]))
      .split("\n")
      .filter((file) => file !== "");

    if (edited.length === 0 && moves.size === 0) {
      if (refused.size > 0) return yield* keep(reasons);

      yield* host.log.info(
        `${repo}: renovate/${group.branch} is already applied`,
      );

      return { kind: "Unchanged" } satisfies Applied;
    }

    yield* Lock.relock(
      path,
      edited,
      [
        ...new Set(
          moving.updates.flatMap(({ dependency }) =>
            // Only a Python package's name is one uv takes
            edited.includes(dependency.file) &&
            dependency.file.endsWith("pyproject.toml") &&
            /^[\w.-]+$/.test(dependency.depName)
              ? [Lockfiles.pythonName(dependency.depName)]
              : [],
          ),
        ),
      ],
      mise,
    );

    // uv moves a held package too, where the updated ones need another version
    const stopped: Array<string> = [];

    for (const { lockfile, held, before } of locks) {
      const moved = Lock.movedHeld(
        before,
        yield* fs.readFileString(paths.join(path, lockfile)),
        held,
      );

      if (moved.length > 0)
        stopped.push(leftAsItWas(lockfile, "the update", moved));
    }

    if (stopped.length > 0) return yield* keep(stopped.join("; "));

    yield* Lock.install(
      path,
      edited.filter((file) => paths.basename(file) === "package.json"),
      mise,
    );

    if (
      edited.some((file) => /(?:^|\/)\.?mise\.toml$/.test(file)) &&
      (yield* fs.exists(paths.join(path, "mise.lock")))
    )
      yield* run(path, "mise", ["lock"]);

    // A moved module needs its go.sum entries, and may move indirect ones
    for (const goMod of edited.filter(
      (file) => paths.basename(file) === "go.mod",
    ))
      yield* Lock.tool(
        mise,
        "go",
        ["mod", "tidy"],
        paths.join(path, paths.dirname(goMod)),
      );

    const changed = yield* changedFiles(path);

    const decided = changed.every((file) => file.startsWith(".github/"))
      ? undefined
      : yield* regressionFor(repo, moving);

    const landed = yield* land({
      repo,
      worktree,
      config: input.config,
      changed,
      regression:
        decided === undefined || !Regression.needed(decided)
          ? Option.none()
          : Option.some(decided),
      checkouts: input.checkouts,
      message: `Update ${group.name}`,
      run: input.context.run,
    });

    if (landed.kind === "Kept") return yield* keep(landed.reason);

    if (landed.kind === "Unchanged") return landed;

    yield* host.log.info(
      `${repo}: committed "Update ${group.name}": ${[...new Set(moving.updates.map(describe))].join(", ")}`,
    );

    return landed;
  });

  return yield* body.pipe(
    Effect.catchTags({
      GitFailed: (error) => keep(`${error.command} failed: ${error.message}`),
      InstallFailed: (error) =>
        keep(`${error.command} failed: ${error.message}`),
    }),
  );
});

/**
 * Whether the config turns a lockfile off: a rule that names it or the manifest
 * beside it, one for lock file maintenance, or, for uv.lock, its manager left
 * out.
 */
const turnedOff = (policy: Policy, repo: string, lockfile: string) => {
  const uv = /(^|\/)uv\.lock$/.test(lockfile);

  const names = uv
    ? ["pep621"]
    : /(^|\/)bun\.lockb?$/.test(lockfile)
      ? ["npm", "bun"]
      : ["npm"];

  // Rules about packages say nothing of a whole lockfile
  const rules = policy.rules.flatMap((rule) => {
    const { fileNames, managers, repositories, updateTypes, ...others } =
      rule.match;

    return (updateTypes?.includes("lockFileMaintenance") ??
      fileNames !== undefined) &&
      Object.values(others).every((value) => value === undefined)
      ? [{ ...rule, match: { fileNames, managers, repositories } }]
      : [];
  });

  return (
    names.some(
      (manager) =>
        settingsFor(
          { ...policy, rules, ignoreDeps: [] },
          {
            manager,
            file: lockfile.replace(
              /[^/]*$/,
              uv ? "pyproject.toml" : "package.json",
            ),
            lockFiles: [lockfile],
            depName: "",
            packageName: "",
            datasource: "",
            currentValue: "",
            depType: "",
          },
          { repository: repo },
        ).enabled === false,
    ) ||
    (uv && !Managers.enabled(policy, "pep621"))
  );
};

/** The pyproject.toml files a uv.lock takes in. */
const manifestsOf = (
  tracked: Iterable<string>,
  locksOf: (manifest: string) => ReadonlyArray<string>,
  lockfile: string,
) =>
  [...tracked].filter(
    (file) =>
      /(^|\/)pyproject\.toml$/.test(file) &&
      !Lock.miseLocks.test(file) &&
      locksOf(file).includes(lockfile),
  );

/**
 * The packages in a uv.lock that the config turns off for the repository, by
 * their normalized names: each as a project the file locks declares it, or, for
 * one only the file names, as a dependency of the project beside it.
 */
const heldIn = Effect.fnUntraced(function* (
  policy: Policy,
  repo: string,
  directory: string,
  lockfile: string,
  manifests: ReadonlyArray<string>,
  updateType?: "lockFileMaintenance",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = new Map<string, string>();

  for (const manifest of manifests)
    files.set(
      manifest,
      yield* fs.readFileString(path.join(directory, manifest)),
    );

  const { dependencies } = yield* Managers.extract(policy, files);
  const held = new Set<string>();

  for (const [name, [lockedVersion]] of Lockfiles.uvPackages(
    yield* fs.readFileString(path.join(directory, lockfile)),
  )) {
    const declared = dependencies.filter(
      (dependency) =>
        dependency.depType !== "build-system.requires" &&
        Lockfiles.pythonName(dependency.depName) === name,
    );

    const found =
      declared.length > 0
        ? declared
        : [
            {
              manager: "pep621",
              file: lockfile.replace(/uv\.lock$/, "pyproject.toml"),
              depName: name,
              packageName: name,
              datasource: "pypi",
              currentValue: "",
              depType: "",
            },
          ];

    const off = found.some(
      (dependency) =>
        settingsFor(
          policy,
          { ...dependency, lockFiles: [lockfile], lockedVersion },
          { repository: repo, updateType },
        ).enabled === false,
    );

    if (off) held.add(name);
  }

  return held;
});

/**
 * Lock file maintenance: write each lockfile afresh, check, and commit. The
 * caller has already decided it is due.
 */
export const maintainLockfiles = Effect.fnUntraced(function* (input: {
  readonly repo: string;
  readonly worktree: Worktree;
  readonly policy: Policy;
  readonly config: DepsConfig;
  readonly context: StepContext;
  readonly mise: boolean;
  readonly checkouts: Checkouts["Service"];
}) {
  const { repo, worktree, mise } = input;
  const { path } = worktree;
  const host = yield* Host;
  const mark = yield* headOf(path);

  const keep = (reason: string) =>
    resetTo(path, mark).pipe(
      Effect.andThen(
        host.log.warn(`${repo}: lock file maintenance kept: ${reason}`),
      ),
      Effect.as(kept(reason)),
    );

  const body = Effect.gen(function* () {
    const tracked = new Set((yield* git(path, ["ls-files", "-z"])).split("\0"));

    const lockfiles = [...tracked].filter(
      (file) =>
        file !== "" &&
        Lock.regenerates(file) &&
        // A uv.lock with no project beside it isn't uv's to upgrade here
        (!/(^|\/)uv\.lock$/.test(file) ||
          tracked.has(file.replace(/uv\.lock$/, "pyproject.toml"))) &&
        !Managers.ignored(input.policy, file) &&
        !turnedOff(input.policy, repo, file),
    );

    if (lockfiles.length === 0) {
      yield* host.log.info(`${repo}: has no lockfile to refresh`);

      return { kind: "Unchanged" } satisfies Applied;
    }

    const locksOf = yield* Lock.uvLocks(path);
    const refused: Array<string> = [];

    for (const lockfile of lockfiles) {
      const held = /(^|\/)uv\.lock$/.test(lockfile)
        ? yield* heldIn(
            input.policy,
            repo,
            path,
            lockfile,
            manifestsOf(tracked, locksOf, lockfile),
            "lockFileMaintenance",
          )
        : new Set<string>();

      const moved = yield* Lock.regenerate(path, lockfile, mise, held);

      if (moved.length > 0)
        refused.push(
          leftAsItWas(lockfile, "upgrading the other packages", moved),
        );
    }

    const changed = yield* changedFiles(path);

    if (refused.length > 0) {
      if (changed.length === 0) return yield* keep(refused.join("; "));

      yield* host.log.warn(
        `${repo}: lock file maintenance leaves a file out: ${refused.join("; ")}`,
      );
    }

    if (changed.length === 0) {
      yield* host.log.info(`${repo}: lockfiles already current`);

      return { kind: "Unchanged" } satisfies Applied;
    }

    const landed = yield* land({
      repo,
      worktree,
      config: input.config,
      changed,
      regression: Option.none(),
      checkouts: input.checkouts,
      message: maintenanceSubject,
      run: input.context.run,
    });

    return landed.kind === "Kept" ? yield* keep(landed.reason) : landed;
  });

  return yield* body.pipe(
    Effect.catchTag("GitFailed", (error) =>
      keep(`${error.command} failed: ${error.message}`),
    ),
  );
});
