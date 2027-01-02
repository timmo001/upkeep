/**
 * The `bump` step: roll a release out to the repositories that use it. `check`
 * waits until an npm package is on the registry (a run that comes too early
 * fails transiently, so it retries), then finds the consumers: code search
 * for the package in `package.json` files and for the repository's workflows
 * pinned to it, plus every tracked repository's `package.json` files read
 * directly, since code search can miss some. One finding for each tracked
 * consumer still behind, leaving one where Renovate still runs (the reading
 * `deps` applies by). `act`, at most four consumers at a time, edits each
 * consumer's pins in a worktree, installs its tools, refreshes its lockfile,
 * commits `Bump <package> to <version>`, then runs the regression check when
 * the release calls for one and the checks at that commit, and pushes. A
 * consumer that can't land keeps its finding, with why, for an agent; one
 * with no check at all isn't pushed, and is held for you once instead.
 */
import { Api, GitHub, Repository, Search } from "@timmo001/effect-gh";
import type { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import {
  defineStep,
  Output,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type { CheckRunner } from "../../agents/run/Checks.ts";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import type { CurrentRun } from "../../runtime/Steps.ts";
import { onMachine } from "../../checkouts/faults.ts";
import { holdUnchecked, land, noCheck } from "../deps/apply.ts";
import { Host } from "../deps/Host.ts";
import * as Lock from "../deps/lock.ts";
import * as Git from "../../checkouts/Git.ts";
import { leftToRenovate } from "../deps/plan.ts";
import * as Regression from "../deps/regression.ts";
import {
  git,
  headOf,
  holdPush,
  listedTools,
  pushingOnce,
  refusedOnce,
  readRepository,
  resetTo,
  sameRepo,
  stepFailed,
  sweepAgain,
  unparked,
  withReason,
  type Failed,
} from "../deps/shared.ts";
import { BumpConfig, sectionKey } from "./config.ts";
import { servedByNpm } from "./npm.ts";
import {
  appliesTo,
  behind,
  currentVersions,
  describe,
  Edit,
  pinnedTags,
  rewrite,
} from "./pins.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

const id = "bump";

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

/** A GitHub Action or tool is `owner/name`; an npm package is a name or `@scope/name`. */
export const isRepository = (name: string) =>
  !name.startsWith("@") && name.includes("/");

const Commit = Schema.Struct({ sha: Schema.String });

const Tree = Schema.Struct({
  tree: Schema.Array(
    Schema.Struct({ path: Schema.String, type: Schema.String }),
  ),
});

const Release = Schema.Struct({
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const Manifest = Schema.Struct({
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String),
  ),
  peerDependencies: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String),
  ),
  optionalDependencies: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String),
  ),
});

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Manifest),
);

/** The commit a release tag names, trying the version as given and then with a `v`. */
const tagCommit = Effect.fnUntraced(function* (
  repo: RepoSlug,
  version: string,
) {
  const host = yield* Host;
  const client = yield* host.github({ repo, use: "read" });

  const read = (tag: string) =>
    Api.json(
      { endpoint: `repos/${repo}/commits/${tag}`, method: "GET" },
      Commit,
    ).pipe(
      Effect.provideService(GitHub, client),
      Effect.map(({ sha }) => ({ sha, tag })),
    );

  return yield* read(version).pipe(
    Effect.catch((first) =>
      version.startsWith("v")
        ? Effect.fail(first)
        : read(`v${version}`).pipe(Effect.catch(() => Effect.fail(first))),
    ),
    Effect.mapError((error) => host.failure(id, error)),
  );
});

/** What a release changes in a consumer, once it can be installed. */
const editOf = Effect.fnUntraced(function* (input: StepInput<"bump">) {
  const host = yield* Host;

  if (isRepository(input.package)) {
    const repo = decodeRepo(input.package);

    if (Option.isNone(repo))
      return yield* stepFailed(id, `${input.package} isn't a repository`);

    const { sha, tag } = yield* tagCommit(repo.value, input.version);

    return Edit.Pins({ repo: input.package, sha, tag });
  }

  const served = yield* servedByNpm(input.package, input.version).pipe(
    Effect.catch((error) =>
      host.log
        .warn(
          `Couldn't ask npm for ${input.package}@${input.version}: ${error.message}`,
        )
        .pipe(Effect.as(false)),
    ),
  );

  if (!served) {
    yield* host.log.info(
      `Waiting for ${input.package}@${input.version} to reach npm`,
    );

    return yield* stepFailed(
      id,
      `${input.package}@${input.version} isn't on npm yet`,
      true,
    );
  }

  return Edit.Dependency({ name: input.package, version: input.version });
});

/** The repositories GitHub's code search names for a query, once each. */
const search = Effect.fnUntraced(function* (query: Search.CodeInput) {
  const host = yield* Host;
  const client = yield* host.user;

  const results = yield* Search.code({ ...query, limit: 1000 }).pipe(
    Effect.provideService(GitHub, client),
    Effect.mapError((error) => host.failure(id, error)),
  );

  return results.flatMap((result) => {
    const repo = decodeRepo(result.repository.nameWithOwner);

    return Option.isSome(repo) ? [repo.value] : [];
  });
});

/** The tracked repositories whose `package.json` files name a package, read directly. */
const manifestUsers = Effect.fnUntraced(function* (
  repos: ReadonlyArray<RepoSlug>,
  name: string,
) {
  const host = yield* Host;

  const found = yield* Effect.forEach(
    repos,
    (repo) =>
      Effect.gen(function* () {
        const client = yield* host.github({ repo, use: "read" });

        const { tree } = yield* Api.json(
          {
            endpoint: `repos/${repo}/git/trees/HEAD?recursive=1`,
            method: "GET",
          },
          Tree,
        ).pipe(Effect.provideService(GitHub, client));

        for (const entry of tree) {
          if (
            entry.type !== "blob" ||
            !appliesTo(Edit.Dependency({ name, version: "0.0.0" }), entry.path)
          )
            continue;

          const text = yield* Repository.readFile({
            repo,
            path: entry.path,
          }).pipe(Effect.provideService(GitHub, client));

          const manifest = decodeManifest(text);

          if (
            Option.isSome(manifest) &&
            [
              manifest.value.dependencies,
              manifest.value.devDependencies,
              manifest.value.peerDependencies,
              manifest.value.optionalDependencies,
            ].some((group) => group !== undefined && name in group)
          )
            return [repo];
        }

        return [];
      }).pipe(
        // A repository that can't be read is left to code search, unless it's the rate limit
        Effect.catch((error) =>
          host.failure(id, error).transient
            ? Effect.fail(host.failure(id, error))
            : host.log
                .warn(
                  `Couldn't read ${repo}'s package.json files: ${error._tag}`,
                )
                .pipe(Effect.as([])),
        ),
      ),
    { concurrency: 6 },
  );

  return found.flat();
});

/** The tracked repositories using a release, but not the released repository itself or one that's parked. */
const consumersOf = Effect.fnUntraced(function* (
  edit: Edit,
  input: StepInput<"bump">,
  context: StepContext,
) {
  const host = yield* Host;
  const tracked = yield* host.tracked;
  const [owner = ""] = input.repo.split("/");

  // A workflow pins an action by `owner/action@`, and a reusable workflow by `owner/action/.github/...@`
  const found = Edit.$is("Pins")(edit)
    ? [
        ...(yield* search({ query: `${edit.repo}@`, owner })),
        ...(yield* search({ query: `${edit.repo}/.github/`, owner })),
      ]
    : [
        ...(yield* search({
          query: edit.name,
          owner,
          filename: "package.json",
        })),
        ...(yield* manifestUsers(tracked, edit.name)),
      ];

  const unique = new Map<string, RepoSlug>();

  for (const repo of found) {
    if (!unique.has(repo.toLowerCase())) unique.set(repo.toLowerCase(), repo);
  }

  const candidates = [...unique.values()]
    .filter(
      (repo) =>
        !sameRepo(repo, input.repo) &&
        !(Edit.$is("Pins")(edit) && sameRepo(repo, edit.repo)) &&
        tracked.some((each) => sameRepo(each, repo)),
    )
    .toSorted();

  return yield* unparked(candidates, context.automation);
});

interface Behind {
  readonly path: string;
  readonly current: ReadonlyArray<string>;
}

/** The files of a consumer the release would change, with the versions they pin now. */
const behindIn = Effect.fnUntraced(function* (repo: RepoSlug, edit: Edit) {
  const host = yield* Host;
  const info = yield* readRepository(id, repo);

  if (info.archived || info.fork) {
    yield* host.log.info(
      `${repo}: skipped, ${info.archived ? "archived" : "a fork"}`,
    );

    return [] satisfies ReadonlyArray<Behind>;
  }

  const client = yield* host.github({ repo, use: "read" });

  const stale = yield* Effect.gen(function* () {
    const { tree } = yield* Api.json(
      {
        endpoint: `repos/${repo}/git/trees/${info.default_branch}?recursive=1`,
        method: "GET",
      },
      Tree,
    );

    const found: Array<Behind> = [];

    for (const entry of tree) {
      if (entry.type !== "blob" || !appliesTo(edit, entry.path)) continue;

      const text = yield* Repository.readFile({
        repo,
        path: entry.path,
        ref: info.default_branch,
      });

      if (rewrite(edit, text) === text) continue;

      found.push({
        path: entry.path,
        current: Edit.$match(edit, {
          Pins: ({ repo: pinned }) => pinnedTags(pinned, text),
          Dependency: ({ name, version }) =>
            currentVersions(name, text).filter((from) => behind(from, version)),
        }),
      });
    }

    return found;
  }).pipe(
    Effect.provideService(GitHub, client),
    Effect.mapError((error) => host.failure(id, error)),
  );

  if (stale.length === 0) return stale;

  const why = yield* leftToRenovate(id, repo, info.default_branch);

  if (Option.isNone(why)) return stale;

  yield* host.log.info(`${repo}: left, ${why.value}`);

  return [] satisfies ReadonlyArray<Behind>;
});

const keyOf = (consumer: string, input: StepInput<"bump">) =>
  `bump:${consumer}:${input.package}@${input.version}`;

export const check = Effect.fn("bump.check")(function* (
  input: StepInput<"bump">,
  context: StepContext,
) {
  const host = yield* Host;
  const edit = yield* editOf(input);
  const consumers = yield* consumersOf(edit, input, context);

  const found = yield* Effect.forEach(
    consumers,
    (repo) =>
      behindIn(repo, edit).pipe(
        Effect.map((files): Array<Finding> =>
          files.length === 0
            ? []
            : [
                {
                  key: keyOf(repo, input),
                  kind: "bump-consumer",
                  summary: `Move ${describe(edit)} in ${repo}`,
                  repo,
                  data: {
                    package: input.package,
                    version: input.version,
                    files: files.map((file) => ({
                      path: file.path,
                      current: [...file.current],
                    })),
                  },
                },
              ],
        ),
        // A consumer that can't be read is left, unless GitHub is rate limiting
        Effect.catch((error) =>
          error.transient
            ? Effect.fail(error)
            : host.log
                .warn(`${repo}: couldn't read it: ${error.message}`)
                .pipe(Effect.as([])),
        ),
      ),
    { concurrency: 4 },
  );

  const findings = found.flat();

  if (findings.length === 0)
    yield* host.log.info(
      `${consumers.length} consumers of ${describe(edit)}, none behind`,
    );

  return findings;
});

type Landed =
  | { readonly kind: "Current" }
  | { readonly kind: "Kept"; readonly reason: string }
  | {
      readonly kind: "Pushed";
      readonly result: Output;
    };

/** What a consumer's edit and checks came to, before any push. */
type Prepared = Landed | { readonly kind: "Ready"; readonly message: string };

/** A release's notes, empty when it has none, or undefined when they couldn't be read. */
const notesOf = Effect.fnUntraced(function* (
  input: StepInput<"bump">,
  edit: Edit,
) {
  const host = yield* Host;
  const client = yield* host.github({ repo: input.repo, use: "read" });
  const tag = Edit.$is("Pins")(edit) ? edit.tag : input.version;

  return yield* Api.json(
    {
      endpoint: `repos/${input.repo}/releases/tags/${tag}`,
      method: "GET",
    },
    Release,
  ).pipe(
    Effect.provideService(GitHub, client),
    Effect.map(({ body }): string | undefined => body ?? ""),
    Effect.catch(() => Effect.succeed(undefined)),
  );
});

interface Moved {
  readonly from: string;
  readonly to: string;
}

/** One consumer: edit its pins, check, commit and push. */
const bumpOne = Effect.fnUntraced(function* (
  repo: RepoSlug,
  edit: Edit,
  input: StepInput<"bump">,
  notes: Effect.Effect<string | undefined>,
  context: StepContext,
  /** Filled with the tools the repository's own config lists. */
  tools: Array<string>,
) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const config = yield* host.section(sectionKey, BumpConfig);

  const attempt = Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts.worktree({
        repo,
        name: "bump",
        run: context.run,
        outside: "a nightly update",
      });

      const { path } = worktree;
      tools.push(...(yield* listedTools(path)));
      const mark = yield* headOf(path);
      const manifests: Array<string> = [];
      const moved: Array<Moved> = [];

      const keep = (reason: string) =>
        resetTo(path, mark).pipe(
          Effect.andThen(host.log.warn(`${repo}: bump kept: ${reason}`)),
          Effect.as({ kind: "Kept", reason } satisfies Landed),
        );

      const files = (yield* git(path, ["ls-files", "-z"]))
        .split("\0")
        .filter((file) => file !== "" && appliesTo(edit, file));

      const edits: Array<{
        readonly file: string;
        readonly current: string;
        readonly next: string;
      }> = [];

      for (const file of files) {
        const current = yield* fs.readFileString(paths.join(path, file));
        const next = rewrite(edit, current);

        if (next !== current) edits.push({ file, current, next });
      }

      if (edits.length === 0) {
        yield* host.log.info(`${repo}: already up to date`);

        return { kind: "Current" } satisfies Landed;
      }

      const body = Effect.gen(function* () {
        // Tools and dependencies, so the checks have what they run on
        yield* checkouts.install(worktree);

        for (const { file, current, next } of edits) {
          yield* fs.writeFileString(paths.join(path, file), next);

          if (Edit.$is("Dependency")(edit)) {
            manifests.push(file);

            for (const from of currentVersions(edit.name, current))
              if (behind(from, edit.version))
                moved.push({ from, to: edit.version });
          }
        }

        const mise = yield* Lock.usesMise(path);

        yield* Lock.install(path, manifests, mise);
        yield* (yield* Git.make).stage([], { cwd: path });

        const changed = (yield* git(path, ["diff", "--cached", "--name-only"]))
          .split("\n")
          .filter((file) => file !== "");

        const text = yield* notes;

        const decided = Regression.worst(
          (moved.length === 0 ? [undefined] : moved).map((change) =>
            Regression.decide({
              from: change?.from,
              to: change?.to,
              notes: text,
            }),
          ),
        );

        const message = `Bump ${input.package} to ${input.version}`;

        const landed = yield* land({
          repo,
          worktree,
          config,
          changed,
          regression:
            decided === undefined || !Regression.needed(decided)
              ? Option.none()
              : Option.some({
                  against: `${input.package} ${input.version}`,
                  why:
                    decided.verdict === "unclear"
                      ? `${decided.why}, which the rules can't settle`
                      : decided.why,
                }),
          checkouts,
          message,
          run: context.run,
        });

        if (landed.kind === "Kept") return yield* keep(landed.reason);

        if (landed.kind === "Unchanged")
          return { kind: "Current" } satisfies Landed;

        return { kind: "Ready", message } satisfies Prepared;
      });

      // One consumer that can't install or build is left for an agent, and the others go on
      const prepared = yield* body.pipe(
        Effect.catchTag("GitFailed", (error) =>
          keep(`${error.command} failed: ${error.message}`),
        ),
        Effect.catchTag("InstallFailed", (error) =>
          keep(`${error.command} failed: ${error.message}`),
        ),
      );

      if (prepared.kind !== "Ready") return prepared;

      const result = yield* refusedOnce(
        checkouts.push(worktree, {
          whose: Whose.Automatic({ since: [worktree.base] }),
          branch: worktree.branch ?? "main",
          run: context.run,
          hold: context.hold,
        }),
      );

      if (Predicate.isTagged(result, "WouldPush")) {
        const held = yield* holdPush({
          step: id,
          context,
          repo,
          would: result,
        });

        return { kind: "Pushed", result: held } satisfies Landed;
      }

      yield* host.log.info(`${repo}: pushed "${prepared.message}"`);

      return {
        kind: "Pushed",
        result: Output.cases.Push.make(result),
      } satisfies Landed;
    }),
  );

  return yield* pushingOnce(attempt);
});

export const act = Effect.fn("bump.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"bump">,
  context: StepContext,
) {
  const host = yield* Host;
  const edit = yield* editOf(input);

  const notes = yield* Effect.cached(
    notesOf(input, edit).pipe(Effect.provideService(Host, host)),
  );

  const consumers = findings.flatMap((finding) =>
    finding.repo === undefined ? [] : [{ repo: finding.repo, finding }],
  );

  const tools = new Map<RepoSlug, Array<string>>();

  const machine = (repo: RepoSlug, text: string) =>
    onMachine(text, tools.get(repo) ?? []);

  const { done, failed } = yield* sweepAgain(
    id,
    consumers,
    4,
    ({ repo, finding }) => {
      const listed: Array<string> = [];

      tools.set(repo, listed);

      return bumpOne(repo, edit, input, notes, context, listed).pipe(
        Effect.map((landed) => ({ finding, landed })),
      );
    },
    {
      lost: (target, { landed }) =>
        landed.kind === "Kept" && machine(target.repo, landed.reason)
          ? target
          : undefined,
      failed: ({ repo }, message) => machine(repo, message),
      merge: (_, second) => second,
      // A consumer is tried again only when nothing was pushed to it
      standing: () => undefined,
    },
  );

  const unchecked = done.flatMap(({ finding, landed }) =>
    landed.kind === "Kept" &&
    landed.reason === noCheck &&
    finding.repo !== undefined
      ? [finding.repo]
      : [],
  );

  const reported = yield* Effect.forEach(unchecked, (repo) =>
    holdUnchecked(repo, context),
  );

  return summarise(
    input,
    done,
    failed,
    findings,
    reported.flatMap(Option.toArray),
  );
});

const summarise = (
  input: StepInput<"bump">,
  done: ReadonlyArray<{ readonly finding: Finding; readonly landed: Landed }>,
  failed: ReadonlyArray<Failed>,
  findings: ReadonlyArray<Finding>,
  reported: ReadonlyArray<Output>,
): StepOutcome => {
  const pushes = done.flatMap(({ landed }) =>
    landed.kind === "Pushed" ? [landed.result] : [],
  );

  const outputs = [...pushes, ...reported];

  // A consumer with no check is no work for an agent, which couldn't check it either
  const kept = done.flatMap(({ finding, landed }) =>
    landed.kind === "Kept" && landed.reason !== noCheck
      ? [withReason(finding, landed.reason)]
      : [],
  );

  const unchecked = done.filter(
    ({ landed }) => landed.kind === "Kept" && landed.reason === noCheck,
  ).length;

  const errored = failed.flatMap((each) => {
    const finding = findings.find((one) => one.repo === each.repo);

    return finding === undefined
      ? []
      : [withReason(finding, each.error.message)];
  });

  const unfinished = [...kept, ...errored];
  // Only a held push: the item saying a consumer has no check holds nothing back to approve
  const held = pushes.filter((output) => Predicate.isTagged(output, "Held"));
  const pushed = pushes.filter((output) => Predicate.isTagged(output, "Push"));

  // Every consumer that was asked for and none landed, nor was already current
  const checksFailed = done.filter(
    ({ landed }) =>
      landed.kind === "Kept" &&
      landed.reason !== Regression.needsCheck &&
      landed.reason !== noCheck,
  ).length;

  const allFailed =
    findings.length > 0 && failed.length + checksFailed === findings.length;

  const name = `${input.package} ${input.version}`;

  if (allFailed)
    return {
      outcome: "failed",
      summary: `Couldn't bump ${name} in any of ${findings.length} consumers`,
      findings: unfinished,
      outputs,
      agent: false,
    };

  if (held.length > 0)
    return {
      outcome: "held",
      summary: `Held the bump of ${name} in ${held.length} consumers`,
      findings: unfinished,
      outputs,
      agent: false,
    };

  if (pushed.length === 0 && unfinished.length === 0 && unchecked > 0)
    return {
      outcome: outputs.length === 0 ? "nothing" : "done",
      summary: `Left ${unchecked} consumers of ${name} with no check unpushed`,
      findings: [],
      outputs,
      agent: false,
    };

  if (outputs.length === 0 && unfinished.length === 0)
    return {
      outcome: "nothing",
      summary: `Every consumer is already on ${name}`,
      findings: [],
      outputs,
      agent: false,
    };

  return {
    outcome: "done",
    summary: `Bumped ${name} in ${pushed.length} consumers${unfinished.length > 0 ? `, ${unfinished.length} left for an agent` : ""}`,
    findings: unfinished,
    outputs,
    agent: false,
  };
};

export const step = defineStep<
  "bump",
  | Host
  | Held
  | Checkouts
  | CheckRunner
  | CurrentRun
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
>({ id, check, act });
