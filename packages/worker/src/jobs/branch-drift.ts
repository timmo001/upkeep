/**
 * The branch-drift job: keep the branches that follow another in step with
 * it. A branch opts in with a `.dot-branch.yml` at its root, naming its mode
 * and, to be rebased, the branch it follows. When one is behind, an agent
 * rebases it in a worktree of its own, following the branch's AGENTS.md, and
 * the worker checks the result and pushes it with a lease, so a branch that
 * moved meanwhile is left alone. Parents go first, and a branch waits while
 * its parent isn't in step, so it's only ever rebased onto a parent that is.
 * One an agent couldn't finish keeps its worktree and session for you for a
 * day, then a fresh agent tries again, so a branch that stays stuck is
 * flagged once a day rather than once and never again.
 */
import { Api, GitHubHttpError } from "@timmo001/effect-gh";
import { Catalogue, EventJobs } from "@upkeep/api";
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { Yaml } from "effect/encoding";
import { reason } from "../Failure";
import * as Lane from "../Lane";
import {
  attention,
  pushed,
  session as keepSession,
  summary,
  trackedRepos,
} from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords, signed } from "./agent";
import { run, usesMise } from "./bump";
import { inbox } from "./fix";

/** The file at a branch's root that says how it's kept in step. */
export const branchFile = EventJobs.branchFile;

/**
 * How a branch is kept: `own` leaves it alone, and `rebase` keeps it on top
 * of `parent`. Commits on the parent that only touch `ignore` don't count as
 * behind, such as a page the branch regenerates itself.
 */
export const BranchFile = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("own") }),
  Schema.Struct({
    mode: Schema.Literal("rebase"),
    parent: Schema.String.check(Schema.isMinLength(1)),
    ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);

export type BranchFile = typeof BranchFile.Type;

const Branch = Schema.Struct({ name: Schema.String });

/** A branch kept on top of its parent. */
export interface Managed {
  readonly branch: string;
  readonly parent: string;
  readonly ignore: ReadonlyArray<string>;
}

/**
 * What became of a branch in a run. Only `in-step` and `rebased` let its
 * children go on. A `needs-you` that `raises` it is new in this run, or a
 * day has passed since it was last raised; one that doesn't was already left
 * for you by an earlier one today.
 */
export type Outcome =
  | { readonly kind: "in-step" }
  | { readonly kind: "rebased"; readonly behind: number }
  | { readonly kind: "waiting"; readonly on: string }
  | { readonly kind: "busy" }
  | { readonly kind: "moved" }
  | {
      readonly kind: "needs-you";
      readonly note: string;
      readonly raises: boolean;
    };

type Options = { readonly cwd: string; readonly trusted: string };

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
      problems.set(entry.branch, `its parents loop back to it`);
    else ordered.push({ ...entry, depth });
  }

  return {
    order: ordered
      .toSorted((a, b) => a.depth - b.depth || a.branch.localeCompare(b.branch))
      .map(({ branch, parent, ignore }) => ({ branch, parent, ignore })),
    problems,
  };
};

/**
 * Keep each branch in order, parents first. One whose parent didn't end in
 * step waits, and holds its own children back the same way.
 */
export const walk = <E, R>(
  order: ReadonlyArray<Managed>,
  held: ReadonlySet<string>,
  keep: (entry: Managed) => Effect.Effect<Outcome, E, R>,
) =>
  Effect.gen(function* () {
    const holding = new Set(held);
    const outcomes: Array<readonly [string, Outcome]> = [];

    for (const entry of order) {
      const outcome: Outcome = holding.has(entry.parent)
        ? { kind: "waiting", on: entry.parent }
        : yield* keep(entry);

      if (outcome.kind !== "in-step" && outcome.kind !== "rebased")
        holding.add(entry.branch);

      outcomes.push([entry.branch, outcome]);
    }

    return outcomes;
  });

/** The repositories a run of this worker is keeping in step now. */
const keeping = new Set<string>();

/** The repositories a run asked for while another had them, to go round again. */
const again = new Set<string>();

const day = 24 * 60 * 60 * 1000;

/**
 * What to do with a branch that's still stuck. One left in Upkeep's own
 * worktree is retried by a fresh agent once that worktree is a day old, and a
 * retry that fails is left and flagged again, so it's flagged once a day. One
 * part way through rebasing in a checkout that isn't Upkeep's is never
 * touched, only flagged again when a day has passed since it last was.
 */
export const whenStuck = (
  stuck:
    | { readonly in: "worktree"; readonly since: number }
    | { readonly in: "checkout"; readonly flagged: number | undefined },
  now: number,
): "retry" | "raise" | "quiet" => {
  if (stuck.in === "worktree")
    return now - stuck.since >= day ? "retry" : "quiet";

  return stuck.flagged === undefined || now - stuck.flagged >= day
    ? "raise"
    : "quiet";
};

/** When each repository's branch stuck in a checkout here was last flagged. */
const flagged = new Map<string, number>();

const missing = (cause: unknown) =>
  cause instanceof GitHubHttpError && cause.status === 404;

/** A branch's file through the GitHub API, none when it has none. */
const readBranchFile = (repo: string, branch: string) =>
  Api.text({
    endpoint: `repos/${repo}/contents/${branchFile}`,
    method: "GET",
    headers: { Accept: "application/vnd.github.raw+json" },
    query: { ref: branch },
  }).pipe(
    Effect.map(Option.some),
    Effect.catchIf(missing, () => Effect.succeed(Option.none<string>())),
  );

const decode = (text: string) =>
  Effect.try({
    try: () => Result.getOrThrow(Yaml.parse(text)),
    catch: (cause) => `isn't valid YAML: ${String(cause)}`,
  }).pipe(
    Effect.flatMap((value) =>
      Schema.decodeUnknownEffect(BranchFile)(value).pipe(
        Effect.mapError(
          (cause) => `doesn't match the expected shape: ${String(cause)}`,
        ),
      ),
    ),
  );

/** Fetch a branch's tip into `origin/<branch>`. */
const fetch = (branch: string, options: Options) =>
  run(
    "git",
    [
      "fetch",
      "--quiet",
      "--no-write-fetch-head",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ],
    options,
  );

const revParse = (rev: string, options: Options) =>
  run("git", ["rev-parse", "--verify", "--quiet", rev], options).pipe(
    Effect.map((sha) => sha.trim()),
  );

/** Whether `ancestor` is in `rev`'s history. */
const contains = (ancestor: string, rev: string, options: Options) =>
  run("git", ["merge-base", "--is-ancestor", ancestor, rev], options).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** Whether a checkout of the repository on this machine is part way through rebasing the branch. */
const rebasing = Effect.fnUntraced(function* (
  branch: string,
  options: Options,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const common = (yield* run(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    options,
  )).trim();

  const linked = path.join(common, "worktrees");

  const gitDirs = [
    common,
    ...((yield* fs.exists(linked))
      ? (yield* fs.readDirectory(linked)).map((name) => path.join(linked, name))
      : []),
  ];

  for (const gitDir of gitDirs)
    for (const kind of ["rebase-merge", "rebase-apply"]) {
      const file = path.join(gitDir, kind, "head-name");

      if (
        (yield* fs.exists(file)) &&
        (yield* fs.readFileString(file)).trim() === `refs/heads/${branch}`
      )
        return true;
    }

  return false;
});

/** The settings a branch's agent runs with. */
const agentSettings = Effect.gen(function* () {
  const settings = yield* Settings.load();
  const agent = settings.branches?.agent ?? settings.heal?.agents?.[0];

  if (agent === undefined)
    return yield* new AgentFailed({
      message:
        "This worker has no branches.agent or heal.agents in its settings",
    });

  return {
    agent,
    opencode: settings.heal?.opencode ?? "opencode2",
    minutes: settings.branches?.sessionMinutes ?? 30,
  };
});

/** The line an agent ends with when it stopped for a person. */
const needsYouLine = "Outcome: needs you";

/** How the agent's line saying what it changed in the branch's own work starts. */
const changeLine = "Change:";

/**
 * One of a branch's own commits: who wrote it and when with its subject, which
 * a rebase keeps, so its replay matches it, and the lines it adds and removes
 * outside what the branch ignores.
 */
export interface OwnCommit {
  readonly key: string;
  readonly subject: string;
  readonly lines: string;
}

/**
 * The subjects of the branch's own commits a rebase changed, added or
 * dropped. One replayed with the same lines doesn't count, and nor does one
 * that only touches what the branch ignores, such as a page it regenerates.
 */
export const reworked = (
  before: ReadonlyArray<OwnCommit>,
  after: ReadonlyArray<OwnCommit>,
) => {
  const was = new Map(before.map((commit) => [commit.key, commit]));
  const now = new Set(after.map((commit) => commit.key));

  return [
    ...after.filter(
      (commit) => commit.lines !== (was.get(commit.key)?.lines ?? ""),
    ),
    ...before.filter((commit) => !now.has(commit.key) && commit.lines !== ""),
  ].map((commit) => commit.subject);
};

/** The agent's one line on what it changed, or null when it gave none. */
export const changeSaid = (said: string | null) => {
  const line = said
    ?.split("\n")
    .map((text) => text.trim())
    .findLast((text) => text.startsWith(changeLine))
    ?.slice(changeLine.length)
    .trim();

  return line === undefined || line === "" || /^none\b/i.test(line)
    ? null
    : line;
};

/**
 * What a rebase changed, for the inbox: the agent's line, or else the
 * subject of the commit it changed. Null when nothing did.
 */
export const changeSubject = (
  said: string | null,
  commits: ReadonlyArray<string>,
) => {
  const [first, ...rest] = commits;

  if (first === undefined) return null;

  return (
    changeSaid(said) ??
    (rest.length === 0 ? first : `${first}, and ${rest.length} more`)
  );
};

/** The commits in a range, oldest first, without merges. */
const commitsIn = Effect.fnUntraced(function* (
  range: string,
  options: Options,
) {
  const listed = yield* run(
    "git",
    [
      "log",
      "--no-merges",
      "--reverse",
      "--format=%H%x00%at%x00%ae%x00%s",
      range,
    ],
    options,
  );

  return listed
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha = "", at = "", email = "", subject = ""] = line.split("\0");

      return { sha, key: `${at} ${email} ${subject}`, subject };
    });
});

/** The files a commit touches and the lines it adds and removes, leaving out what's ignored. */
const linesOf = (
  sha: string,
  ignore: ReadonlyArray<string>,
  options: Options,
) =>
  run(
    "git",
    [
      "show",
      "--format=",
      "--no-color",
      "--no-ext-diff",
      "--unified=0",
      sha,
      "--",
      ".",
      ...ignore.map((ignored) => `:(exclude)${ignored}`),
    ],
    options,
  ).pipe(
    Effect.map((diff) =>
      diff
        .split("\n")
        .filter(
          (line) =>
            line.startsWith("diff --git") ||
            ((line.startsWith("+") || line.startsWith("-")) &&
              !line.startsWith("+++") &&
              !line.startsWith("---")),
        )
        .join("\n"),
    ),
  );

/**
 * What a rebase changed in the branch's own commits: those it had before,
 * leaving out its parent's, which may since have been rewritten, against
 * those on top of the parent's tip now.
 */
const ownWork = Effect.fnUntraced(function* (
  entry: Managed,
  base: string,
  start: string,
  target: string,
  options: Options,
) {
  const parents = new Set(
    (yield* commitsIn(`${base}..${target}`, options)).map(
      (commit) => commit.key,
    ),
  );

  const withLines = (
    commits: ReadonlyArray<{ sha: string; key: string; subject: string }>,
  ) =>
    Effect.forEach(commits, (commit) =>
      linesOf(commit.sha, entry.ignore, options).pipe(
        Effect.map((lines) => ({
          key: commit.key,
          subject: commit.subject,
          lines,
        })),
      ),
    );

  const before = yield* withLines(
    (yield* commitsIn(`${base}..${start}`, options)).filter(
      (commit) => !parents.has(commit.key),
    ),
  );

  const after = yield* withLines(yield* commitsIn(`${target}..HEAD`, options));

  return reworked(before, after);
});

const prompt = (entry: Managed, target: string, base: string, own: number) =>
  [
    `This worktree is \`${entry.branch}\`, which is kept on top of \`${entry.parent}\`. Rebase it onto \`${entry.parent}\` at ${target} (\`origin/${entry.parent}\` here), following this branch's AGENTS.md for how it's rebased, how to settle conflicts and what to check.`,
    "",
    `The branch's own commits are \`${base}..HEAD\` (${own}), so \`git rebase --onto ${target} ${base}\` replays just those, even where \`${entry.parent}\` was rewritten. It stands in for whatever AGENTS.md says to rebase onto.`,
    `\`${branchFile}\` is this branch's own: on a conflict in it keep this branch's side, and don't change it.`,
    "",
    "Run the checks AGENTS.md names once the rebase is done, and fix what the rebase broke in the commit it came from.",
    "The worker's push runs the repository's pre-push hooks, such as hk or husky, and a hook that fails leaves the rebase for a person, so run what they run too, and make it pass.",
    "Don't push: the worker pushes once you've finished.",
    inbox,
    `If AGENTS.md says to ask before something the rebase needs, or a conflict needs a decision only a person can make, stop where you are and end with the line \`${needsYouLine}\`.`,
    "End with a short summary of what conflicted and how you settled it, for someone reading it cold.",
    `Make the summary's last line \`${changeLine} <what now works differently in ${entry.branch}, in one line like a commit subject>\` when you changed what any of its own commits do, such as settling a conflict or fixing what the rebase broke. Say what changed, not that it was rebased or which commits moved. When its commits only replayed, or you only regenerated a generated file, make it \`${changeLine} none\`.`,
  ].join("\n");

/** Run the agent in its session, for at most its minutes. */
const work = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  title: string,
  text: string,
  minutes: number,
  options: Options,
) {
  const outcome = yield* run(
    opencode,
    [
      "run",
      "--auto",
      "--session",
      session,
      "--title",
      title,
      yield* signed(opencode, session, text, options),
    ],
    options,
  ).pipe(
    Effect.as(undefined),
    Effect.catch((error) =>
      Effect.succeed(
        `The agent stopped: ${error instanceof Error ? error.message : String(error)}`,
      ),
    ),
    Effect.timeoutOption(`${minutes} minutes`),
    Effect.map(
      Option.getOrElse(() => `The agent ran out of its ${minutes} minutes`),
    ),
  );

  if (outcome !== undefined) yield* RunLog.warn(outcome);

  return outcome ?? null;
});

/**
 * Why the agent's result can't be pushed as it is, or null when it can: the
 * rebase has to be finished and clean, hold the parent's tip, have moved, and
 * leave the branch's own file as it was.
 */
const unfinished = Effect.fnUntraced(function* (
  start: string,
  target: string,
  options: Options,
) {
  const fs = yield* FileSystem.FileSystem;

  for (const kind of ["rebase-merge", "rebase-apply"]) {
    const gitPath = (yield* run(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-path", kind],
      options,
    )).trim();

    if (yield* fs.exists(gitPath)) return "the rebase is still in progress";
  }

  if ((yield* run("git", ["status", "--porcelain"], options)).trim() !== "")
    return "it left changes that aren't committed";

  const head = yield* revParse("HEAD", options);

  if (head === start) return "the branch didn't move";

  if (!(yield* contains(target, head, options)))
    return `the result doesn't have ${target.slice(0, 8)}, the parent's tip`;

  const before = yield* revParse(`${start}:${branchFile}`, options);

  const after = yield* revParse(`HEAD:${branchFile}`, options).pipe(
    Effect.orElseSucceed(() => ""),
  );

  if (before !== after) return `${branchFile} changed`;

  return null;
});

/**
 * Rebase one branch that's behind with an agent, then push what it did with
 * a lease on the tip it started from.
 */
const rebase = Effect.fnUntraced(function* (
  repo: string,
  entry: Managed,
  behind: number,
  place: Worktrees.Place,
) {
  const trusted = yield* Worktrees.root;
  const setup = yield* agentSettings;
  const directory = yield* Worktrees.checkout(repo, entry.branch, place);
  const options = { cwd: directory, trusted };

  // Until the agent starts, a failure leaves nothing for you, so the
  // worktree goes and the next run tries again
  const prepared = yield* Effect.gen(function* () {
    yield* fetch(entry.parent, options);

    if (yield* usesMise(directory))
      yield* run("mise", ["trust"], { cwd: directory, trusted: "" });

    const start = yield* revParse("HEAD", options);
    const target = yield* revParse(`origin/${entry.parent}`, options);

    // The fork point finds the branch's own commits after its parent was
    // rewritten, from the parent's reflog; without one, the merge base
    const base = yield* run(
      "git",
      ["merge-base", "--fork-point", `origin/${entry.parent}`, "HEAD"],
      options,
    ).pipe(
      Effect.catch(() =>
        run("git", ["merge-base", `origin/${entry.parent}`, "HEAD"], options),
      ),
      Effect.map((sha) => sha.trim()),
    );

    const own = Number(
      (yield* run(
        "git",
        ["rev-list", "--count", `${base}..HEAD`],
        options,
      )).trim(),
    );

    const session = yield* createSession(setup.opencode, setup.agent, options);

    return { start, target, base, own, session };
  }).pipe(Effect.tapCause(() => Worktrees.discard(directory)));

  const { start, target, base, own, session } = prepared;

  yield* RunLog.info(
    `${entry.branch}: ${behind} behind ${entry.parent}, rebasing in OpenCode session ${session} in ${directory}`,
  );

  // The lane is free for the next run once an agent is going
  yield* Lane.release;

  const stopped = yield* work(
    setup.opencode,
    session,
    `Rebase ${entry.branch} onto ${entry.parent}`,
    prompt(entry, target, base, own),
    setup.minutes,
    options,
  );

  const said = yield* lastWords(setup.opencode, session, options).pipe(
    Effect.orElseSucceed(() => null),
  );

  // The session goes on the run, so its page opens it and your answer in the
  // Inbox resumes it
  const left = (why: string) =>
    keepSession(session, directory).pipe(
      Effect.as({
        kind: "needs-you",
        note: `${why}; its worktree ${directory} and session ${session} are kept for you`,
        raises: true,
      } satisfies Outcome),
    );

  if (stopped !== null) return yield* left(stopped);

  if (said?.includes(needsYouLine) === true)
    return yield* left("the agent stopped for you");

  const why = yield* unfinished(start, target, options);

  if (why !== null) return yield* left(why);

  // A rebase that only replayed the branch's own commits changed nothing
  // worth reading. When they can't be compared, only the agent's own line
  // on what it changed goes to the inbox
  const changed = yield* ownWork(entry, base, start, target, options).pipe(
    Effect.map((commits) => changeSubject(said, commits)),
    Effect.orElseSucceed(() => changeSaid(said)),
  );

  const pushedTo = yield* run(
    "git",
    [
      "push",
      "--quiet",
      `--force-with-lease=refs/heads/${entry.branch}:${start}`,
      "origin",
      `HEAD:refs/heads/${entry.branch}`,
    ],
    options,
  ).pipe(
    Effect.andThen(revParse("HEAD", options)),
    Effect.map(Option.some),
    Effect.catch((cause) =>
      RunLog.warn(`${entry.branch}: the push failed: ${String(cause)}`).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
  );

  if (Option.isNone(pushedTo)) {
    // A branch pushed while the agent worked keeps what was pushed, and the
    // next run rebases it again from there, so nothing is left for you
    const now = yield* fetch(entry.branch, options).pipe(
      Effect.andThen(revParse(`origin/${entry.branch}`, options)),
      Effect.orElseSucceed(() => start),
    );

    if (now === start)
      return yield* left("the push failed, and the branch hasn't moved");

    yield* Worktrees.discard(directory);

    return { kind: "moved" } satisfies Outcome;
  }

  if (changed !== null) yield* pushed(repo, pushedTo.value, changed, false);
  else
    yield* RunLog.info(
      `${entry.branch}: its own commits replayed unchanged, so nothing goes to the inbox`,
    );

  yield* Worktrees.discard(directory);

  return { kind: "rebased", behind } satisfies Outcome;
});

/**
 * Keep one branch in step: count how far behind its parent it is, leaving
 * out the commits that only touch what it ignores, and rebase it when it's
 * behind and nothing else has it.
 */
const keep = Effect.fnUntraced(function* (
  repo: string,
  entry: Managed,
  worktrees: Worktrees.Run,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = repo.split("/").at(-1) ?? repo;

  const own = yield* Worktrees.forAgent(
    "branch",
    false,
    `${name}-${entry.branch}`,
  );

  const place = own.place(repo);

  const directory = yield* worktrees.checkout(repo, entry.branch, {
    submodules: false,
  });

  const options = { cwd: directory, trusted: worktrees.trusted };

  yield* fetch(entry.parent, options);

  const behind = Number(
    (yield* run(
      "git",
      [
        "rev-list",
        "--count",
        `origin/${entry.branch}..origin/${entry.parent}`,
        "--",
        ".",
        ...entry.ignore.map((ignored) => `:(exclude)${ignored}`),
      ],
      options,
    )).trim(),
  );

  const left = (yield* Worktrees.agents("branch")).find(
    (agent) => path.basename(agent.directory) === place.name,
  );

  if (behind === 0) {
    flagged.delete(`${repo} ${entry.branch}`);

    // In step again, so whatever an earlier agent left is done with
    if (left !== undefined && (yield* fs.exists(left.directory))) {
      yield* Worktrees.discard(left.directory);
      yield* RunLog.info(
        `${entry.branch}: in step again, so removed the worktree left in ${left.directory}`,
      );
    }

    return { kind: "in-step" } satisfies Outcome;
  }

  const now = yield* Clock.currentTimeMillis;
  const key = `${repo} ${entry.branch}`;

  if (left !== undefined) {
    if (whenStuck({ in: "worktree", since: left.changed }, now) === "quiet")
      return {
        kind: "needs-you",
        note: `${behind} behind, and still left for you in ${left.directory}`,
        raises: false,
      } satisfies Outcome;

    yield* Worktrees.discard(left.directory);
    yield* RunLog.info(
      `${entry.branch}: left in ${left.directory} for a day, so removed it to rebase again`,
    );
  } else if (yield* rebasing(entry.branch, options)) {
    const raises =
      whenStuck({ in: "checkout", flagged: flagged.get(key) }, now) === "raise";

    if (raises) flagged.set(key, now);

    return {
      kind: "needs-you",
      note: `${behind} behind, and a checkout here is part way through rebasing it`,
      raises,
    } satisfies Outcome;
  }

  flagged.delete(key);

  return yield* rebase(repo, entry, behind, place);
});

const describe = (outcome: Outcome) => {
  switch (outcome.kind) {
    case "in-step":
      return "in step";
    case "rebased":
      return `rebased, ${outcome.behind} behind before`;
    case "waiting":
      return `waiting for ${outcome.on}`;
    case "busy":
      return "another run here is keeping its branches, and goes round again for this one";
    case "moved":
      return "pushed to while the agent rebased it, so it's rebased again from there";
    case "needs-you":
      return outcome.note;
  }
};

/** Keep one repository's managed branches in step, parents first. */
const keepRepository = Effect.fnUntraced(function* (
  repo: string,
  worktrees: Worktrees.Run,
) {
  const branches = (yield* Api.pages(
    {
      endpoint: `repos/${repo}/branches`,
      method: "GET",
      query: { per_page: 100 },
    },
    Schema.Array(Branch),
  )).flatMap((page) => page.map((branch) => branch.name));

  const files = new Map<string, BranchFile>();
  const broken = new Map<string, string>();

  for (const branch of branches) {
    const text = yield* readBranchFile(repo, branch);

    if (Option.isNone(text)) continue;

    const file = yield* decode(text.value).pipe(Effect.result);

    if (Result.isFailure(file))
      broken.set(branch, `${branchFile} ${file.failure}`);
    else files.set(branch, file.success);
  }

  const { order, problems } = inOrder(files, new Set(branches));
  const held = new Map([...broken, ...problems]);

  const outcomes = yield* walk(order, new Set(held.keys()), (entry) =>
    keep(repo, entry, worktrees).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed({
          kind: "needs-you",
          note: reason(cause),
          raises: true,
        } satisfies Outcome),
      ),
    ),
  );

  const all: ReadonlyArray<readonly [string, Outcome]> = [
    ...[...held].map(
      ([branch, note]) =>
        [
          branch,
          { kind: "needs-you", note, raises: true } satisfies Outcome,
        ] as const,
    ),
    ...outcomes,
  ];

  for (const [branch, outcome] of all) {
    const line = `${repo} ${branch}: ${describe(outcome)}`;

    yield* outcome.kind === "needs-you" ? RunLog.warn(line) : RunLog.info(line);
  }

  return all;
});

/** Keep the managed branches of each repository tracked for the job in step. */
export const branchDrift = Effect.fnUntraced(function* () {
  const worktrees = yield* Worktrees.forRun(Catalogue.branchDrift.id);
  const repos = yield* trackedRepos(Catalogue.branchDrift.id);
  const outcomes: Array<readonly [string, Outcome]> = [];

  for (const repo of repos) {
    const name = repo.split("/").at(-1) ?? repo;

    if (keeping.has(repo)) {
      again.add(repo);
      yield* RunLog.info(
        `${repo}: another run here is keeping its branches, so that run goes round again`,
      );
      outcomes.push([`${name} branches`, { kind: "busy" }]);
      continue;
    }

    keeping.add(repo);

    const kept = yield* Effect.gen(function* () {
      const latest = new Map<string, Outcome>();
      let passes = 0;

      // A push while this run worked asks for another run, which leaves the
      // repository to this one, so it goes round until nothing asked, a few
      // times at most; the next push or the daily run takes it from there
      do {
        again.delete(repo);
        passes += 1;

        for (const [branch, outcome] of yield* keepRepository(repo, worktrees))
          if (!(
            outcome.kind === "in-step" && latest.get(branch)?.kind === "rebased"
          ))
            latest.set(branch, outcome);
      } while (again.has(repo) && passes < 5);

      return latest;
    }).pipe(Effect.ensuring(Effect.sync(() => keeping.delete(repo))));

    for (const [branch, outcome] of kept)
      outcomes.push([`${name} ${branch}`, outcome]);
  }

  const of = (kind: Outcome["kind"]) =>
    outcomes.flatMap(([name, outcome]) =>
      outcome.kind === kind ? [name] : [],
    );

  const rebased = of("rebased");
  const yours = of("needs-you");

  // Only what each branch ended as counts, so a branch that failed on one
  // pass and was rebased on the next doesn't need you
  if (
    outcomes.some(
      ([, outcome]) => outcome.kind === "needs-you" && outcome.raises,
    )
  )
    yield* attention;

  yield* summary(
    [
      rebased.length === 0
        ? "Nothing rebased"
        : `Rebased ${rebased.join(", ")}`,
      `${of("in-step").length} in step`,
      ...(yours.length === 0 ? [] : [`${yours.join(", ")} need you`]),
      ...(of("waiting").length === 0
        ? []
        : [`${of("waiting").join(", ")} waiting on a parent`]),
      ...(of("busy").length === 0
        ? []
        : [`${of("busy").join(", ")} left to another run here`]),
      ...(of("moved").length === 0
        ? []
        : [`${of("moved").join(", ")} pushed to meanwhile`]),
    ].join(", "),
  );

  if (rebased.length === 0 && yours.length === 0 && of("moved").length === 0)
    return skipped;
}, Effect.scoped);
