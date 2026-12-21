/**
 * Branches that follow another: a branch opts in with a `.dot-branch.yml` at
 * its root, naming its mode and, to be rebased, the branch it follows. The
 * pure rules, lifted from the old branch-drift job: parents come before their
 * children; a branch is behind when its parent has commits it lacks, leaving
 * out those that only touch what it ignores; one whose parent isn't in step
 * waits, so it's only ever rebased onto a parent that is; and a branch
 * flagged but still stuck, its change open in Held, isn't found again until
 * a day has passed. The reads that feed them come from the repository's
 * mirror, so nothing is checked out.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Effect, Result, Schema } from "effect";
import * as YAML from "yaml";
import * as Git from "../../checkouts/Git.ts";
import { ofGit, RepoProblem } from "./Problem.ts";

/** The file at a branch's root that says how it's kept in step. */
export const branchFile = ".dot-branch.yml";

/**
 * How a branch is kept: `own` leaves it alone, and `rebase` keeps it on top
 * of `parent`. Commits on the parent that only touch `ignore` don't count as
 * behind, such as a page the branch regenerates itself.
 */
export const BranchFile = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("own") }),
  Schema.Struct({
    mode: Schema.Literal("rebase"),
    parent: Schema.NonEmptyString,
    ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);

export type BranchFile = typeof BranchFile.Type;

/** A branch kept on top of its parent. */
export interface Managed {
  readonly branch: string;
  readonly parent: string;
  readonly ignore: ReadonlyArray<string>;
}

const firstLine = (text: string) => text.split("\n")[0] ?? text;

/** A branch's file as written, or what's wrong with it. */
export const decodeBranchFile = (text: string) =>
  Result.try({
    try: () => YAML.parse(text, { logLevel: "error" }),
    catch: (cause) =>
      `isn't valid YAML: ${cause instanceof Error ? firstLine(cause.message) : String(cause)}`,
  }).pipe(
    Result.flatMap((value) =>
      Schema.decodeUnknownResult(BranchFile)(value).pipe(
        Result.mapError(
          (error) =>
            `doesn't match the expected shape: ${firstLine(error.message)}`,
        ),
      ),
    ),
  );

/**
 * The branches to rebase, parents first, and those that can't be: a parent
 * that isn't a branch, or parents that loop.
 */
export const inOrder = (
  files: ReadonlyMap<string, BranchFile>,
  branches: ReadonlySet<string>,
) => {
  const managed = new Map<string, Managed>();

  for (const [branch, file] of files)
    if (file.mode === "rebase")
      managed.set(branch, {
        branch,
        parent: file.parent,
        ignore: file.ignore ?? [],
      });

  const depthOf = (
    branch: string,
    seen: ReadonlySet<string>,
  ): number | undefined => {
    const entry = managed.get(branch);

    if (entry === undefined) return 0;

    if (seen.has(branch)) return undefined;

    const parent = depthOf(entry.parent, new Set([...seen, branch]));

    return parent === undefined ? undefined : parent + 1;
  };

  const ordered: Array<Managed & { readonly depth: number }> = [];
  const problems = new Map<string, string>();

  for (const entry of managed.values()) {
    const depth = depthOf(entry.branch, new Set());

    if (!branches.has(entry.parent))
      problems.set(entry.branch, `its parent ${entry.parent} isn't a branch`);
    else if (depth === undefined)
      problems.set(entry.branch, "its parents loop back to it");
    else ordered.push({ ...entry, depth });
  }

  return {
    order: ordered
      .toSorted((a, b) => a.depth - b.depth || a.branch.localeCompare(b.branch))
      .map(({ branch, parent, ignore }) => ({ branch, parent, ignore })),
    problems,
  };
};

export const day = 24 * 60 * 60 * 1000;

/**
 * When a branch was last found, as drift remembers it, and, once its landing
 * was undone, the commit its parent was at then: drift leaves the branch alone
 * until the parent has a new commit.
 */
export const BranchState = Schema.Struct({
  foundAt: Schema.Number,
  undone: Schema.optionalKey(Schema.Struct({ parentTip: Schema.String })),
});

export interface BranchState extends Schema.Schema.Type<typeof BranchState> {}

/** A repository's branches' state, by branch. */
export const BranchesState = Schema.Record(Schema.String, BranchState);

export type BranchesState = typeof BranchesState.Type;

/** The step-state key of a repository's branches. */
export const branchesKey = (repo: RepoSlug) => `branch/${repo}`;

/**
 * Whether a branch found before is still stuck: its change is open in Held
 * and a day hasn't passed since it was found, so it isn't found again until
 * it has. A branch never found, or with nothing held for it, is never quiet.
 */
export const stuck = (
  foundAt: number | undefined,
  held: boolean,
  now: number,
) => held && foundAt !== undefined && now - foundAt < day;

/** What a managed branch is, this run. */
export type Standing =
  | { readonly kind: "in-step" }
  | { readonly kind: "behind"; readonly behind: number }
  | { readonly kind: "waiting"; readonly on: string }
  | { readonly kind: "quiet"; readonly behind: number }
  | { readonly kind: "undone"; readonly behind: number };

export interface Inputs {
  readonly behind: (entry: Managed) => number;
  readonly foundAt: (branch: string) => number | undefined;
  /** Whether a change for this branch is held open. */
  readonly held: (entry: Managed) => boolean;
  /** Whether the branch's landing was undone and its parent hasn't moved since. */
  readonly undone: (entry: Managed) => boolean;
  readonly now: number;
}

/**
 * Whether a held item is the change for this branch of the repository: the
 * agent step's subject for a branch finding ends `@<branch>:` (drift groups
 * its findings without splitting kinds) or `@<branch>:branch`, so a review
 * stuck for one branch doesn't quiet the repository's others.
 */
export const heldFor = (
  item: {
    readonly about: { readonly repo?: string; readonly subject?: string };
  },
  repo: string,
  branch: string,
) =>
  item.about.repo === repo &&
  (item.about.subject?.endsWith(`@${branch}:`) === true ||
    item.about.subject?.endsWith(`@${branch}:branch`) === true);

/**
 * Where each branch stands, parents first. One whose parent isn't in step,
 * behind, waiting or quiet, waits and holds its own children back the same
 * way, so a branch is found only when every branch above it is in step.
 */
export const standings = (order: ReadonlyArray<Managed>, inputs: Inputs) => {
  const notInStep = new Set<string>();
  const result: Array<readonly [Managed, Standing]> = [];

  for (const entry of order) {
    const standing: Standing = notInStep.has(entry.parent)
      ? { kind: "waiting", on: entry.parent }
      : ((behind): Standing =>
          behind === 0
            ? { kind: "in-step" }
            : inputs.undone(entry)
              ? { kind: "undone", behind }
              : stuck(
                    inputs.foundAt(entry.branch),
                    inputs.held(entry),
                    inputs.now,
                  )
                ? { kind: "quiet", behind }
                : { kind: "behind", behind })(inputs.behind(entry));

    if (standing.kind !== "in-step") notInStep.add(entry.branch);

    result.push([entry, standing]);
  }

  return result;
};

/** What a `branches` finding carries for the agent step, which rebases the branch in a worktree of it and pushes with a lease. */
export const BranchData = Schema.Struct({
  branch: Schema.String,
  parent: Schema.String,
  ref: Schema.String,
  rewrite: Schema.Boolean,
  behind: Schema.Int,
});

export interface BranchData extends Schema.Schema.Type<typeof BranchData> {}

export const decodeBranchData = Schema.decodeUnknownOption(BranchData);

export const encodeBranchData = Schema.encodeSync(BranchData);

const remote = (branch: string) => `refs/remotes/origin/${branch}`;

/** A branch's tip as the mirror last saw it. */
export const tipOf = Effect.fn("drift.branches.tip")(function* (
  mirror: string,
  branch: string,
) {
  const git = yield* Git.make;

  const out = yield* git
    .run(["rev-parse", remote(branch)], { cwd: mirror })
    .pipe(Effect.mapError(ofGit));

  return out.trim();
});

/** What a repository's mirror says of its branches. */
export interface Found {
  readonly branches: ReadonlySet<string>;
  readonly files: ReadonlyMap<string, BranchFile>;
}

/**
 * Every branch of the mirror with a `.dot-branch.yml`, decoded. A file that
 * doesn't decode is the repository's own problem.
 */
export const read = Effect.fn("drift.branches.read")(function* (
  repo: RepoSlug,
  mirror: string,
) {
  const git = yield* Git.make;
  const cwd = { cwd: mirror };

  const listed = yield* git
    .run(["for-each-ref", "--format=%(refname)", "refs/remotes/origin"], cwd)
    .pipe(Effect.mapError(ofGit));

  const branches = new Set(
    listed
      .split("\n")
      .map((ref) => ref.replace(/^refs\/remotes\/origin\//, ""))
      .filter(
        (name) => name !== "" && name !== "HEAD" && !name.startsWith("refs/"),
      ),
  );

  const files = new Map<string, BranchFile>();

  for (const branch of branches) {
    const present = yield* git
      .run(["ls-tree", "--name-only", remote(branch), "--", branchFile], cwd)
      .pipe(Effect.mapError(ofGit));

    if (present.trim() === "") continue;

    const text = yield* git
      .run(["show", `${remote(branch)}:${branchFile}`], cwd)
      .pipe(Effect.mapError(ofGit));

    const file = decodeBranchFile(text);

    if (Result.isFailure(file))
      return yield* new RepoProblem({
        message: `${repo} ${branch}: ${branchFile} ${file.failure}`,
      });

    files.set(branch, file.success);
  }

  return { branches, files } satisfies Found;
});

/**
 * How many commits the parent has that the branch lacks, leaving out those
 * that only touch what the branch ignores.
 */
export const behindOf = Effect.fn("drift.branches.behind")(function* (
  mirror: string,
  entry: Managed,
) {
  const git = yield* Git.make;

  const counted = yield* git
    .run(
      [
        "rev-list",
        "--count",
        `${remote(entry.branch)}..${remote(entry.parent)}`,
        ...(entry.ignore.length === 0
          ? []
          : [
              "--",
              ".",
              ...entry.ignore.map((ignored) => `:(exclude)${ignored}`),
            ]),
      ],
      { cwd: mirror },
    )
    .pipe(Effect.mapError(ofGit));

  const count = Number(counted.trim());

  return Number.isInteger(count) ? count : 0;
});
