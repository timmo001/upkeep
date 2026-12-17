/**
 * The Shepherd fix job: take the next pull request with trusted events
 * waiting, one fix per pull request at a time, and fix what came in. It
 * works in the pull request's own worktree, reused by each fix, on its
 * branch's tip. Code does what needs no agent first: bringing the branch up
 * to date with its base, by a merge commit or, for a stack, a rebase of
 * every layer, through `gh stack rebase` or by hand when gh stack can't, and
 * running the formatter for a failed format check.
 * What's left goes to an agent working from a copy of the session the pull
 * request was pushed from, reused by later fixes, or from a write-up of it
 * without one. The agent commits and picks the fix's row; the rules can only
 * make that row stricter, and its outcome under the pull request's setting
 * decides whether the fix is pushed or held. Each fix pushes once, at its
 * end. Nothing is force-pushed but a rebased stack, in one atomic push leased
 * on what GitHub had.
 */
import { Api as GitHubApi } from "@timmo001/effect-gh";
import { GhCommandError, Stack } from "@timmo001/effect-gh/cli";
import { type Api, Domain } from "@upkeep/api";
import {
  Cause,
  Config,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { run } from "../Command";
import { pretty } from "../Failure";
import * as JobSessions from "../JobSessions";
import * as Lane from "../Lane";
import * as Notes from "../Notes";
import * as Wiki from "../Wiki";
import { Reporter, session as keepSession, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import * as PullRequests from "../shepherd/PullRequests";
import {
  abort,
  carry,
  contains,
  detach,
  judgeStack,
  localTips,
  movesOf,
  originTips,
  paused,
  pushStack,
  PushRefused,
  restack,
  Restacked,
  tipOf,
} from "../shepherd/Restack";
import * as Rows from "../shepherd/Rows";
import * as Suggest from "../shepherd/Suggest";
import { fixingSkill } from "../shepherd/Fixing";
import * as Talk from "../shepherd/Talk";
import * as Worktrees from "../Worktrees";
import {
  AgentFailed,
  createSession,
  lastWords,
  type Model,
  modelName,
  sessionModel,
} from "./agent";
import { usesMise } from "./bump";
import { containers } from "./fix";

/** What the pull requests' worktrees are named for. */
export const worktreeKind = "shepherd";

/** A pull request's worktree ID: the same for each fix, so they reuse it. */
export const worktreeId = (pr: { readonly id: string }) =>
  pr.id.slice(-8).toLowerCase();

type Options = { readonly cwd: string; readonly trusted: string };

const git = (args: ReadonlyArray<string>, options: Options) =>
  run("git", args, options);

const headOf = (options: Options) =>
  git(["rev-parse", "HEAD"], options).pipe(Effect.map((sha) => sha.trim()));

const nameOf = (pr: Domain.ShepherdPr) => `${pr.repo}#${pr.number ?? "?"}`;

/**
 * Where a pull request's branch is pushed: origin's branch, or a fork's,
 * reached at its own URL.
 */
export interface Target {
  readonly remote: string;
  readonly branch: string;
}

/**
 * Push the worktree's tip to the pull request's branch. When the branch moved
 * on GitHub since, it's merged in and pushed again, never forced.
 */
export const push = Effect.fnUntraced(function* (
  target: Target,
  options: Options,
) {
  const { remote, branch } = target;

  const attempt = git(
    ["push", "--quiet", remote, `HEAD:refs/heads/${branch}`],
    options,
  );

  yield* attempt.pipe(
    Effect.catch(() =>
      Effect.gen(function* () {
        yield* RunLog.info(
          `${branch} moved on GitHub, so it's merged in first`,
        );
        yield* git(
          ["fetch", "--quiet", remote, `refs/heads/${branch}`],
          options,
        );
        yield* git(["merge", "--no-edit", "FETCH_HEAD"], options);
        yield* attempt;
      }),
    ),
  );
});

/**
 * A fork's URL as origin is reached, such as over SSH, with the fork's
 * `owner/name` in place of the base repository's.
 */
export const forkUrl = (origin: string, base: string, fork: string) => {
  const at = origin.toLowerCase().indexOf(base.toLowerCase());

  return at === -1
    ? `https://github.com/${fork}.git`
    : `${origin.slice(0, at)}${fork}${origin.slice(at + base.length)}`;
};

/** Lockfiles a merge conflict in is settled by installing again, and with what. */
const lockfiles: ReadonlyMap<string, string> = new Map([
  ["bun.lock", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
]);

/**
 * Settle a merge whose only conflicts are in lockfiles: take the base's, then
 * install again so each holds both sides' dependencies, and commit the merge.
 * Returns whether it did.
 */
const settleLockfiles = Effect.fnUntraced(function* (options: Options) {
  const path = yield* Path.Path;

  const unmerged = (yield* git(
    ["diff", "--name-only", "--diff-filter=U"],
    options,
  ))
    .split("\n")
    .flatMap((file) => (file.trim() === "" ? [] : [file.trim()]));

  if (
    unmerged.length === 0 ||
    !unmerged.every((file) => lockfiles.has(path.basename(file)))
  )
    return false;

  return yield* Effect.gen(function* () {
    for (const file of unmerged) {
      yield* git(["checkout", "--theirs", "--", file], options);
      yield* run(lockfiles.get(path.basename(file)) ?? "npm", ["install"], {
        cwd: path.join(options.cwd, path.dirname(file)),
        trusted: options.trusted,
      });
      yield* git(["add", "--", file], options);
    }

    yield* git(["commit", "--quiet", "--no-edit"], options);

    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't settle the lockfiles: ${pretty(cause)}`).pipe(
        Effect.as(false),
      ),
    ),
  );
});

/**
 * A stacked pull request Shepherd can't bring up to date by itself, and why.
 * A GitHub stack only merges with a linear history, so it never falls back to
 * a merge commit: the fix stops and asks you instead. It fails the steps of
 * the rebase, and {@link updateBase} returns it.
 */
export class StackStopped extends Schema.TaggedError<StackStopped>()(
  "StackStopped",
  { why: Schema.String },
) {
  override get message() {
    return this.why;
  }
}

/**
 * A stack rebase that finished, but changes what some of its layers' files
 * do, as a conflict settled the same way as before can. The branches are
 * left rebased, unpushed, for the agent to check, rather than stopping.
 */
export class StackJudged extends Data.TaggedClass("StackJudged")<{
  readonly changed: ReadonlyArray<{
    readonly branch: string;
    readonly files: ReadonlyArray<string>;
  }>;
  readonly why: string;
}> {}

/** What a failed gh stack command said last, or its failure in words. */
const stackReason = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);

  const said =
    error instanceof GhCommandError
      ? error.stderr.trim().split("\n").at(-1)?.trim()
      : undefined;

  return said === undefined || said === "" ? pretty(cause) : said;
};

/**
 * Point a local branch at origin's tip, fetched first, as gh stack works on
 * the local branches and pushes them over origin's. GitHub's is the one
 * Shepherd fixes, as for any pull request, so a stale local copy, such as one
 * left behind by a fix that was held, is moved rather than replayed. Another
 * Shepherd worktree still on it is left detached first; one of yours checked
 * out on it can't be moved, and fails.
 */
export const matchOrigin = Effect.fnUntraced(function* (
  branch: string,
  options: Options,
) {
  yield* git(
    [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ],
    options,
  );
  yield* freeBranch(branch, options);
  yield* git(["branch", "--force", branch, `origin/${branch}`], options);
});

/**
 * Leave any other of Shepherd's worktrees that still has `branch` checked
 * out detached at its tip, as a fix of a stack works on every layer's branch
 * and one left on a branch would hold it from the next. Worktrees that aren't
 * Shepherd's are left alone.
 */
const freeBranch = Effect.fnUntraced(function* (
  branch: string,
  options: Options,
) {
  const listed = yield* git(["worktree", "list", "--porcelain"], options);

  for (const entry of listed.split("\n\n")) {
    const where = /^worktree (.+)$/m.exec(entry)?.[1];
    const held = /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1];
    const named = where?.split("/").at(-1) ?? "";

    if (
      where === undefined ||
      held !== branch ||
      where === options.cwd ||
      !named.startsWith(`upkeep-agent-${worktreeKind}-`)
    )
      continue;

    yield* detach({ cwd: where, trusted: options.trusted });
    yield* RunLog.info(
      `Left ${named} detached, as it still had ${branch} checked out`,
    );
  }
});

/** A stack rebase paused on a conflict, with what's left to do by hand. */
type Paused = Data.TaggedEnum.Value<Restacked, "Paused">;

/**
 * A push GitHub refused, as a branch moved there meanwhile, as `value` and a
 * warning rather than a failed run: the next fix starts from what's there.
 */
const unlessRefused =
  <B>(name: string, value: B) =>
  <A, E, R>(pushing: Effect.Effect<A, E, R>) =>
    pushing.pipe(
      Effect.catch((error) =>
        error instanceof PushRefused
          ? RunLog.warn(`${name}: ${error.message}`).pipe(Effect.as(value))
          : Effect.fail(error),
      ),
    );

/** Whether bringing a stack up to date stopped part way, on a conflict. */
const isPaused = Restacked.$is("Paused");

/** What bringing a stack up to date came to. */
type Rebased = "synced" | "current" | "rebase-conflict" | Paused | StackJudged;

/**
 * Bring a stack up to date with its trunk, every open layer GitHub has
 * included, and leave it unpushed for the fix to push once, with whatever
 * else it does. `gh stack rebase` goes first when gh stack knows the whole
 * stack and nothing in it is a merge; otherwise, or when it fails for
 * anything but a conflict, each layer is rebased by hand. The worktree is
 * left detached at the pull request's branch, unless a rebase stopped on a
 * conflict, which is left paused for the agent. A rebase that drops merge
 * commits and so would change what a layer does is undone and fails with
 * {@link StackStopped}; one that changes what a layer does otherwise is
 * kept, as {@link StackJudged}, for the agent to check. Anything else is
 * only a notice.
 */
const rebaseStack = (
  full: PullRequests.Full,
  stack: PullRequests.Stack,
  options: Options,
) =>
  rebaseStackOn(full, stack, options).pipe(
    Effect.tap((result) =>
      result === "rebase-conflict" || isPaused(result)
        ? Effect.void
        : detach(options),
    ),
    Effect.tapError(() => abort(options).pipe(Effect.andThen(detach(options)))),
    // Commands fail untyped, so the stop is picked out as a value here
    Effect.catch((error) =>
      error instanceof StackStopped
        ? Effect.succeed<Rebased | StackStopped>(error)
        : Effect.fail(error),
    ),
  );

const rebaseStackOn = Effect.fnUntraced(function* (
  full: PullRequests.Full,
  stack: PullRequests.Stack,
  options: Options,
) {
  const cwd = { cwd: options.cwd };
  const branches = stack.layers.map((layer) => layer.branch);
  const trunk = `origin/${stack.trunk}`;

  const stopped = (what: string) => (cause: Cause.Cause<unknown>) =>
    Effect.fail(new StackStopped({ why: `${what}: ${stackReason(cause)}` }));

  // Every layer's branch as GitHub has it, whatever was left here before
  const matchAll = Effect.gen(function* () {
    yield* detach(options);

    for (const branch of branches) yield* matchOrigin(branch, options);
  });

  yield* Effect.gen(function* () {
    yield* git(
      [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${stack.trunk}:refs/remotes/origin/${stack.trunk}`,
      ],
      options,
    );
    yield* matchAll;
    yield* git(["switch", "--quiet", full.branch], options);
  }).pipe(
    Effect.catchCause(stopped("Couldn't match the stack's branches to GitHub")),
  );

  // A rebase drops merge commits, and any edits made in them, so a stack
  // with some is judged by its code after
  const merges = yield* Effect.forEach(branches, (branch, index) =>
    git(
      [
        "rev-list",
        "--count",
        "--merges",
        `${index === 0 ? trunk : `origin/${branches[index - 1] ?? ""}`}..origin/${branch}`,
      ],
      options,
    ).pipe(Effect.map((out) => Number(out.trim()) > 0)),
  ).pipe(Effect.map((each) => each.some(Boolean)));

  // gh stack goes first when it knows every open layer GitHub has
  const known =
    !merges &&
    (yield* Effect.gen(function* () {
      yield* Stack.checkout(full.number, cwd);

      const view = yield* Stack.view(cwd);

      const open = new Set(
        view.branches
          .filter((branch) => !branch.isMerged && !branch.isQueued)
          .map((branch) => branch.name),
      );

      return branches.every((branch) => open.has(branch));
    }).pipe(Effect.orElseSucceed(() => false)));

  const byGh = !known
    ? ("by-hand" as const)
    : yield* Stack.rebase({}, cwd).pipe(
        Effect.as("done" as const),
        Effect.catchTag("GhCommandError", (error) =>
          Stack.exitReason(error) === "conflict"
            ? Effect.succeed("conflict" as const)
            : Effect.fail(error),
        ),
        Effect.catchCause((cause) =>
          Stack.abortRebase(cwd).pipe(
            Effect.ignore,
            Effect.andThen(
              RunLog.warn(
                `gh stack couldn't rebase ${full.branch}'s stack (${stackReason(cause)}), so it's rebased by hand`,
              ),
            ),
            Effect.andThen(matchAll),
            Effect.as("by-hand" as const),
          ),
        ),
      );

  if (byGh === "conflict") return "rebase-conflict" as const;

  if (byGh === "by-hand") {
    const restacked = yield* restack(
      branches,
      trunk,
      yield* originTips(branches, options),
      options,
    ).pipe(
      Effect.catchCause(stopped(`Couldn't rebase ${full.branch}'s stack`)),
    );

    if (isPaused(restacked)) return restacked;
  }

  yield* detach(options);

  if ((yield* movesOf(branches, options)).length === 0)
    return "current" as const;

  const changed = yield* judgeStack(branches, trunk, options);

  const changes = changed
    .map(({ branch, files }) => `${files.join(", ")} do on ${branch}`)
    .join("; ");

  if (changed.length > 0 && merges) {
    yield* matchAll;

    return yield* new StackStopped({
      why: `Rebasing the stack onto ${stack.trunk} would change what ${changes}, as the rebase drops its merge commits and the edits in them. Nothing was pushed`,
    });
  }

  if (changed.length > 0)
    return new StackJudged({
      changed,
      why: `Rebasing the stack onto ${stack.trunk} changes what ${changes}`,
    });

  yield* git(["switch", "--quiet", full.branch], options);

  return "synced" as const;
});

/**
 * Bring a stack's layers into step with each other, by hand, after `put`
 * moved one of them to a new tip: each layer above is rebased onto the one
 * below from where that one was, in `old`, or the local tips before `put`. A
 * layer that conflicts is left where it was, for the next fix. The worktree
 * ends up detached.
 */
const stepUp = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  options: Options,
  put?: { readonly branch: string; readonly tip: string },
  old?: ReadonlyMap<string, string>,
) {
  yield* detach(options);

  const was = old ?? (yield* localTips(branches, options));

  if (put !== undefined)
    yield* git(["update-ref", `refs/heads/${put.branch}`, put.tip], options);

  const restacked = yield* restack(branches, null, was, options);

  if (isPaused(restacked)) {
    yield* abort(options);
    yield* RunLog.warn(
      `${restacked.branch} conflicts with the layer below it, so it's left as it was for the next fix`,
    );
  }

  yield* detach(options);
});

/**
 * Bring the branch up to date with its base, by code alone, leaving it
 * unpushed for the fix to push once. A pull request in a stack of two or
 * more, `stack` as GitHub has it, is rebased with the rest of the stack, by
 * {@link rebaseStack}, never merged into. Anything else takes a merge commit:
 * one whose only conflicts are in lockfiles is settled by installing again,
 * and any other that conflicts is undone and left for the agent.
 */
export const updateBase = Effect.fnUntraced(function* (
  full: PullRequests.Full,
  options: Options,
  stack: PullRequests.Stack = PullRequests.alone(full),
) {
  // A fork's branch isn't on origin, so it always takes a merge
  if (!full.fork && stack.layers.length > 1)
    return yield* rebaseStack(full, stack, options);
  yield* git(
    [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${full.base}:refs/remotes/origin/${full.base}`,
    ],
    options,
  );

  const merged = yield* git(
    ["merge", "--no-edit", `origin/${full.base}`],
    options,
  ).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

  if (merged) return "merged" as const;

  if (yield* settleLockfiles(options)) return "lockfiles" as const;

  yield* git(["merge", "--abort"], options).pipe(Effect.ignore);

  return "conflict" as const;
});

/** The package manager a repository's lockfile says it uses. */
const managerOf = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const has = (file: string) => fs.exists(path.join(directory, file));

  if ((yield* has("bun.lock")) || (yield* has("bun.lockb")))
    return { manager: "bun", install: ["install", "--frozen-lockfile"] };

  if (yield* has("pnpm-lock.yaml"))
    return { manager: "pnpm", install: ["install", "--frozen-lockfile"] };

  if (yield* has("yarn.lock"))
    return { manager: "yarn", install: ["install", "--immutable"] };

  return { manager: "npm", install: ["ci"] };
});

const PackageScripts = Schema.Struct({
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

/**
 * Run the repository's formatter, as a mise `format` task or a package
 * script, installing what a package script needs first. Returns whether it
 * changed anything, or none when there's no formatter to run.
 */
const format = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = (name: string) => path.join(options.cwd, name);

  const mise = yield* fs
    .readFileString(file("mise.toml"))
    .pipe(Effect.orElseSucceed(() => ""));

  if (/^\[tasks\.format\]|^\s*\[tasks\."?format"?\]/m.test(mise))
    yield* run("mise", ["run", "format"], options);
  else {
    const scripts = yield* fs.readFileString(file("package.json")).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(PackageScripts)),
      ),
      Effect.map(({ scripts }) => scripts ?? {}),
      Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})),
    );

    if (scripts["format"] === undefined) return Option.none<boolean>();

    const { manager, install } = yield* managerOf(options.cwd);

    yield* run(manager, install, options);
    yield* run(manager, ["run", "format"], options);
  }

  const changed =
    (yield* git(["status", "--porcelain"], options)).trim() !== "";

  if (changed) {
    yield* git(["add", "--all"], options);
    yield* git(["commit", "--quiet", "-m", "Format"], options);
  }

  return Option.some(changed);
});

/** How big the commits since `from` are, leaving merges out. */
export const sizeOf = Effect.fnUntraced(function* (
  from: string,
  options: Options,
) {
  return sizeIn(
    yield* git(
      ["log", "--no-merges", "--numstat", "--format=", `${from}..HEAD`],
      options,
    ),
  );
});

/**
 * How big the commits a fix made on one layer of a stack are: those on it
 * now that weren't at `old`, leaving out what came from what it sits on,
 * `below` now and `oldBelow` at `old`: the layer under it, or the trunk for
 * the bottom one. A rebase copies the layer's own commits with their author,
 * date and subject, so a copy counts for nothing here, even one a conflict
 * changed: the agent's row says what resolving it came to.
 */
const layerSize = Effect.fnUntraced(function* (
  old: string,
  oldBelow: string,
  now: string,
  below: string,
  options: Options,
) {
  const identity = "%an%x09%at%x09%s";

  const had = new Set(
    (yield* git(
      ["log", "--no-merges", `--format=${identity}`, old, `^${oldBelow}`],
      options,
    )).split("\n"),
  );

  // Each commit's identity on the line after a separator, then its numstat
  const log = yield* git(
    [
      "log",
      "--no-merges",
      "--numstat",
      `--format=%x1e${identity}`,
      "--cherry-pick",
      "--right-only",
      `${old}...${now}`,
      `^${below}`,
    ],
    options,
  );

  return sizeIn(
    log
      .split("\x1e")
      .flatMap((commit) => {
        const [id = "", ...stat] = commit.split("\n");

        return had.has(id) ? [] : stat;
      })
      .join("\n"),
  );
});

/** Lines and files from `git log --numstat`. */
const sizeIn = (numstat: string) => {
  let lines = 0;
  const files = new Set<string>();

  for (const row of numstat.split("\n")) {
    const [added = "", removed = "", file = ""] = row.split("\t");

    if (file === "") continue;

    files.add(file);
    lines += (Number(added) || 0) + (Number(removed) || 0);
  }

  return { lines, files: [...files] } satisfies Rows.Size;
};

const SessionInfo = Schema.Struct({
  data: Schema.Struct({ id: Schema.String }),
});

const cacheRoot = Config.String("XDG_CACHE_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.cache`)),
  ),
  Config.map((root) => `${root}/upkeep/shepherd`),
);

/**
 * The session the agent works in, in the worktree: the copy an earlier fix
 * made, or a new copy of the session the pull request was pushed from, from
 * this machine or imported from the server's export, or else a new session
 * with nothing in it. Never the session itself, which stays as it was.
 */
const sessionFor = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  exported: Api.SessionExport | null,
  opencode: string,
  agent: Model | undefined,
  options: Options,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const api = (args: ReadonlyArray<string>) =>
    run(opencode, ["api", ...args], options);

  const exists = (id: string) =>
    api(["get", `/api/session/${id}`]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const moveHere = (id: string) =>
    api([
      "post",
      `/api/session/${id}/move`,
      "--data",
      JSON.stringify({ directory: options.cwd }),
    ]).pipe(Effect.asVoid);

  const fork = (id: string) =>
    api(["post", `/api/session/${id}/fork`, "--data", "{}"]).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(SessionInfo)),
      ),
      Effect.map(({ data }) => data.id),
    );

  if (pr.fork !== null && (yield* exists(pr.fork))) {
    yield* moveHere(pr.fork);
    yield* JobSessions.mark(opencode, pr.fork, options);

    return { session: pr.fork, from: "reused" as const };
  }

  if (pr.session !== null) {
    if (!(yield* exists(pr.session)) && exported !== null) {
      const folder = yield* cacheRoot;
      const file = path.join(folder, `${pr.session}.json`);

      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(file, exported.export);
      yield* RunLog.info(`Importing session ${pr.session} from the server`);
      yield* run(
        opencode,
        ["session", "import", file, "--directory", options.cwd],
        options,
      ).pipe(Effect.ensuring(fs.remove(file).pipe(Effect.ignore)));
    }

    if (yield* exists(pr.session)) {
      const copy = yield* fork(pr.session);

      yield* moveHere(copy);
      // The copy carries the original's metadata; it's this run's now
      yield* JobSessions.mark(opencode, copy, options);

      return { session: copy, from: "copied" as const };
    }

    yield* RunLog.warn(
      `Session ${pr.session} isn't here and wasn't shared, so the agent starts from a write-up`,
    );
  }

  if (agent === undefined)
    return yield* new AgentFailed({
      message:
        "There's no agent for a fix without a session: set shepherd.agent or add one to heal.agents in the worker's settings",
    });

  return {
    session: yield* createSession(opencode, agent, options),
    from: "fresh" as const,
  };
});

const PullBody = Schema.Struct({ body: Schema.NullOr(Schema.String) });

/**
 * A description without what its repository's template leaves behind: the
 * template's comments and the boxes no one ticked.
 */
const withoutTemplate = (body: string) =>
  body
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((line) => !/^\s*[-*] \[ \]/.test(line))
    .join("\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();

/** A pull request as an agent with no session to start from reads it. */
const writeUp = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  full: PullRequests.Full,
  options: Options,
) {
  const { body } = yield* GitHubApi.json(
    {
      endpoint: `repos/${pr.repo}/pulls/${full.number}`,
      method: "GET",
    },
    PullBody,
  ).pipe(Effect.orElseSucceed(() => ({ body: null })));

  const stat = yield* git(
    ["diff", "--stat", `origin/${full.base}...HEAD`],
    options,
  ).pipe(Effect.orElseSucceed(() => "(the diff couldn't be read)"));

  return [
    "You have no session to start from: this is the pull request as it stands.",
    "",
    `Its description:`,
    "",
    withoutTemplate(body ?? "") || "(none)",
    "",
    `What it changes against ${full.base}:`,
    "",
    stat.trim(),
  ].join("\n");
});

/**
 * What's left of bringing the branch up to date for the agent: nothing, a
 * merge that conflicted, or a stack rebase paused on a conflict.
 */
type Base = "current" | "conflict" | "rebase";

/** Your note on a held fix you sent back, as its event's key marks it. */
const isSentBack = (event: Domain.ShepherdEvent) =>
  event.kind === "feedback" && event.key.startsWith("feedback:");

/** What the agent is told of your note from resuming a stopped pull request. */
const resumedLines = (events: ReadonlyArray<Domain.ShepherdEvent>) =>
  events.some(
    (event) => event.kind === "feedback" && event.key.startsWith("resume:"),
  )
    ? [
        'A feedback item that starts "On resuming:" is the person\'s note from resuming Shepherd after it stopped. No held fix is behind it: act on it as it says.',
        "",
      ]
    : [];

/**
 * What the agent is told of a stack rebase that stopped on a conflict: gh
 * stack's, finished with `gh stack rebase --continue`, or Upkeep's own by
 * hand, finished with `git rebase --continue` and then the commands it left.
 */
const rebaseLines = (paused: Paused | null, what: string, when = "") =>
  paused === null
    ? [
        `${what}, and \`gh stack rebase\` stopped on conflicts in this worktree. Resolve them, \`git add\` the files and run \`gh stack rebase --continue\` until it finishes${when}. Don't push: Upkeep does.`,
        "",
      ]
    : [
        `${what}, and Upkeep's rebase of \`${paused.branch}\` stopped on conflicts in this worktree. Resolve them, \`git add\` the files and run \`git rebase --continue\` until it finishes${paused.steps.length > 1 ? ", then run these in order, resolving any conflict one stops on the same way" : ""}${when}. Don't push: Upkeep does.`,
        "",
        ...(paused.steps.length > 1
          ? [...paused.steps.slice(1).map((step) => `- \`${step}\``), ""]
          : []),
      ];

/**
 * How to work, as the upkeep-shepherd-fixing skill says, the first time a
 * session is told; one it carries on from earlier fixes already has it.
 */
const howToWork = (from: "reused" | "copied" | "fresh") =>
  from === "reused"
    ? [
        "Work as the upkeep-shepherd-fixing skill says, as in your earlier fixes here.",
        "",
      ]
    : [
        "How to work, as the upkeep-shepherd-fixing skill says:",
        "",
        fixingSkill,
        "",
        containers,
      ];

/** The row a fix by code alone lands in. */
const codeRow = "Base branch merge, lockfile";

/** The row a merge whose lockfiles conflicted lands in. */
const lockfileRow =
  "Conflict only in lockfiles, generated files or untouched lines";

/**
 * Where the pull request sits in its stack, for the agent: every layer bottom
 * first, and what that means for where a fix goes. Nothing for one on its own.
 */
const stackSection = (
  repo: string,
  number: number,
  stack: PullRequests.Stack,
) =>
  stack.layers.length < 2
    ? []
    : [
        `It's one layer of a stack of ${stack.layers.length} pull requests, bottom first, each merging into the one before and the first into \`${stack.trunk}\`:`,
        "",
        ...stack.layers.map(
          (layer, index) =>
            `${index + 1}. ${repo}#${layer.number}, \`${layer.branch}\`: ${layer.title}${layer.number === number ? " (this one)" : ""}`,
        ),
        "",
        "Each pull request's diff is only what its own layer adds. Keep every fix to this layer: when what's asked is about code a layer below adds, change nothing for it and say which layer it belongs in on the Stop line, so the author decides. Upkeep brings the layers above up to date once your fix is pushed, so don't repeat it in them. Never merge, rebase, check out or push other layers yourself.",
        "",
      ];

/** What the agent is told: where it is, what came in, and the table. */
const promptFor = (input: {
  readonly pr: Domain.ShepherdPr;
  readonly full: PullRequests.Full;
  readonly events: ReadonlyArray<Domain.ShepherdEvent>;
  readonly directory: string;
  readonly from: "reused" | "copied" | "fresh";
  readonly base: Base;
  /** Upkeep's own stack rebase, when that's what stopped. */
  readonly paused: Paused | null;
  readonly stack: PullRequests.Stack;
  readonly writeUp: string | null;
  /** A decision model's first read of each item's row, one input among the rest. */
  readonly suggested: ReadonlyArray<string>;
  readonly notes: string;
  readonly minutes: number;
  /** The repository's own steward skill, when it has one, by its path. */
  readonly steward: string | null;
}) => {
  const { pr, full } = input;

  return [
    `You're Shepherd, looking after ${pr.repo}#${full.number}, "${full.title}" (${full.url}), on its branch \`${full.branch}\` into \`${full.base}\`.`,
    input.from === "fresh"
      ? "This is a new session."
      : `This session is a copy of ${pr.session ?? "the session it was pushed from"}, the session the pull request was pushed from${input.from === "reused" ? ", carried on from earlier fixes" : ""}. The person you worked with isn't here: Shepherd acts for them. Its Inbox thread is theirs, not yours: never post there or anywhere in the Inbox.`,
    `You're working in ${input.directory}, a worktree Upkeep made at the tip of \`${full.branch}\`, detached. Upkeep makes and removes it: never create, switch or remove worktrees, and stay in this one.`,
    "",
    ...stackSection(pr.repo, full.number, input.stack),
    ...(input.writeUp === null ? [] : [input.writeUp, ""]),
    "What came in, for you to deal with:",
    "",
    ...input.events.map(
      (event, index) =>
        `${index + 1}. ${event.kind}${event.author === null ? "" : ` by ${event.author}`}: ${event.title}${event.url === null ? "" : ` (${event.url})`}`,
    ),
    "",
    ...(input.events.some(isSentBack)
      ? [
          "A feedback item is the person's note on your last fix, which was held for their approval and sent back. That fix is merged into this worktree, not pushed: change it as the note says, committing on top, and it's decided again with the rest.",
          "",
        ]
      : []),
    ...resumedLines(input.events),
    ...(input.base === "conflict"
      ? [
          `It conflicts with \`${full.base}\`: merge \`origin/${full.base}\` into it with a merge commit, resolving the conflicts, never rebasing.`,
          "",
        ]
      : []),
    ...(input.base === "rebase"
      ? rebaseLines(input.paused, `It's stacked on \`${full.base}\``)
      : []),
    `The pull request's setting is ${pr.setting}. Each fix lands in a row of this table, and that row's outcome decides what happens to it: ship pushes it, show pushes it and marks it out for the person, ask holds it for their approval, and follow-up leaves it for an issue of its own.`,
    "",
    Rows.tableFor(pr.setting),
    "",
    "Picking the row: when in doubt, the stricter row wins. Sizes are measured against the merge base. Upkeep checks the size and the files you touched, and can only move the fix to a stricter row.",
    "",
    ...(input.suggested.length === 0
      ? []
      : [
          `A decision model's first read of each item's row, from its title alone. It's one input: check it against the code and the threads, and decide for yourself.`,
          "",
          ...input.suggested,
          "",
        ]),
    ...(input.steward === null
      ? []
      : [
          `This repository has a steward skill at ${input.steward}, with its own rules for pull requests. Read it first; it comes before the rules below.`,
          "",
        ]),
    ...howToWork(input.from),
    input.notes,
    "",
    `You have ${input.minutes} minutes. End as the skill says, with these lines after your summary:`,
    "",
    "Row: <the row the fix lands in, word for word from the table; for several fixes, the strictest>",
    "Evidence: <one line: what you checked, such as the tests you ran>",
    "Stop: <why> (only when Shepherd should stop on this pull request and ask the person, such as Copilot contradicting itself or a fix you've tried before failing again; never because the fix needs approval, which its row already decides)",
    "",
    Talk.instructions,
  ].join("\n");
};

/**
 * What the agent fixing a whole stack is told: every layer, bottom first,
 * with what came in on each, numbered in one run through the stack in the
 * order `events` has them, and how to fix each on its own layer.
 */
const promptForStack = (input: {
  readonly lead: Domain.ShepherdPr;
  readonly layers: ReadonlyArray<{
    readonly pr: Domain.ShepherdPr;
    readonly full: PullRequests.Full;
  }>;
  readonly trunk: string;
  readonly events: ReadonlyArray<Domain.ShepherdEvent>;
  readonly directory: string;
  readonly from: "reused" | "copied" | "fresh";
  readonly base: Base;
  readonly paused: Paused | null;
  readonly judged: StackJudged | null;
  readonly writeUp: string | null;
  readonly suggested: ReadonlyArray<string>;
  readonly notes: string;
  readonly minutes: number;
  readonly steward: string | null;
}) => {
  const { lead } = input;
  let item = 0;

  return [
    `You're Shepherd, looking after a stack of ${input.layers.length} pull requests in ${lead.repo}, bottom first, each merging into the one before and the first into \`${input.trunk}\`:`,
    "",
    ...input.layers.map(
      ({ pr, full }, index) =>
        `${index + 1}. ${pr.repo}#${full.number}, "${full.title}" (${full.url}), on \`${full.branch}\``,
    ),
    "",
    input.from === "fresh"
      ? "This is a new session."
      : `This session is a copy of ${lead.session ?? "the session it was pushed from"}, the session ${lead.repo}#${lead.number ?? "?"} was pushed from${input.from === "reused" ? ", carried on from earlier fixes" : ""}. The person you worked with isn't here: Shepherd acts for them. Its Inbox thread is theirs, not yours: never post there or anywhere in the Inbox.`,
    `You're working in ${input.directory}, a worktree Upkeep made for the stack, detached. Each layer's branch is checked out nowhere else and matches GitHub. Upkeep makes and removes the worktree: never create, switch or remove worktrees, and stay in this one.`,
    "",
    ...(input.writeUp === null ? [] : [input.writeUp, ""]),
    "What came in, for you to deal with, by the layer it came in on:",
    "",
    ...input.layers.flatMap(({ pr, full }) => {
      const mine = input.events.filter((event) => event.pr === pr.id);

      return mine.length === 0
        ? []
        : [
            `On ${pr.repo}#${full.number} (\`${full.branch}\`):`,
            "",
            ...mine.map((event) => {
              item += 1;

              return `${item}. ${event.kind}${event.author === null ? "" : ` by ${event.author}`}: ${event.title}${event.url === null ? "" : ` (${event.url})`}`;
            }),
            "",
          ];
    }),
    ...(input.events.some(isSentBack)
      ? [
          input.base === "rebase"
            ? "A feedback item is the person's note on your last fix, which was held for their approval and sent back. The stack is rebased again here, so that fix isn't on its branches: redo what it did, changed as the note says, and it's decided again with the rest."
            : "A feedback item is the person's note on your last fix, which was held for their approval and sent back. That fix is on each layer's branch here, not pushed: change it as the note says, committing on top, and it's decided again with the rest.",
          "",
        ]
      : []),
    ...resumedLines(input.events),
    ...(input.judged !== null
      ? [
          `The stack is being brought up to date with its trunk. Upkeep rebased every layer onto \`${input.trunk}\` and the rebase finished, unpushed, but it changes what ${input.judged.changed.map(({ branch, files }) => `${files.map((file) => `\`${file}\``).join(", ")} do on \`${branch}\``).join("; ")}, past what \`${input.trunk}\` changed. Before anything else, check each of those against what its layer did before (\`origin/<branch>\`) and what \`${input.trunk}\` changed, and fix on its layer whatever the rebase got wrong. The rebase is part of your fix: pick its row as for a conflict you resolved. Don't push: Upkeep does.`,
          "",
        ]
      : input.base === "rebase"
        ? rebaseLines(
            input.paused,
            "The stack is being brought up to date with its trunk",
            ", before anything else",
          )
        : []),
    "How to work on a stack:",
    "",
    "- Fix each item on the layer whose code it's about: `git switch <its branch>`, change and commit there. Something asked on one layer that's about code a layer below adds is fixed on that lower layer.",
    "- Work from the bottom up. Upkeep rebases the layers above a layer you committed on once you're done, and stops if one conflicts, so when you know a layer above will conflict, carry it up yourself with `git rebase --onto <layer's new tip> <layer's old tip> <branch above>`, resolving the conflicts.",
    "- Never merge the trunk in, rebase onto the trunk, or push: Upkeep checks every layer is in step and pushes the whole stack in one go.",
    "",
    `The setting is ${lead.setting}. Each fix lands in a row of this table, and the stack's strictest row decides what happens to all of it: ship pushes it, show pushes it and marks it out for the person, ask holds the whole stack for their approval, and follow-up leaves it for an issue of its own.`,
    "",
    Rows.tableFor(lead.setting),
    "",
    "Picking the row: when in doubt, the stricter row wins. Sizes are the commits you added on every layer together: a layer's own commits a rebase copied, conflicts and all, and what the trunk brought in don't count, so pick a conflict's row for how you resolved it. Upkeep checks the size and the files you touched, and can only move the fix to a stricter row.",
    "",
    ...(input.suggested.length === 0
      ? []
      : [
          `A decision model's first read of each item's row, from its title alone. It's one input: check it against the code and the threads, and decide for yourself.`,
          "",
          ...input.suggested,
          "",
        ]),
    ...(input.steward === null
      ? []
      : [
          `This repository has a steward skill at ${input.steward}, with its own rules for pull requests. Read it first; it comes before the rules below.`,
          "",
        ]),
    ...howToWork(input.from),
    input.notes,
    "",
    `You have ${input.minutes} minutes. End as the skill says, with these lines after your summary, saying which layer each fix went on:`,
    "",
    "Row: <the row, word for word from the table; for several fixes, the strictest>",
    "Evidence: <one line: what you checked, such as the tests you ran>",
    "Stop: <why> (only when Shepherd should stop on the stack and ask the person, such as Copilot contradicting itself or a fix you've tried before failing again; never because the fix needs approval, which its row already decides)",
    "",
    Talk.instructions,
  ].join("\n");
};

/** Where a repository may carry its own skill for its pull requests. */
const stewardPaths = [
  ".claude/skills/steward/SKILL.md",
  ".agents/skills/steward/SKILL.md",
];

/** The worktree's steward skill, by its path in it, or null without one. */
const stewardOf = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (const relative of stewardPaths)
    if (
      yield* fs
        .exists(path.join(directory, relative))
        .pipe(Effect.orElseSucceed(() => false))
    )
      return relative;

  return null;
});

/** A line `Name: value` from what the agent said last. */
const lineOf = (said: string | null, name: string) =>
  new RegExp(`^${name}:\\s*(.+?)\\s*$`, "im").exec(said ?? "")?.[1] ?? null;

/**
 * The pull request's own worktree at its branch's tip, and where its branch
 * is pushed: origin's, or a fork's at its own URL. A fork's branch isn't on
 * origin, but its pull request's head is.
 */
export const prepare = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  full: PullRequests.Full,
) {
  const trusted = yield* Worktrees.root;

  const place = (yield* Worktrees.forAgent(
    worktreeKind,
    false,
    worktreeId(pr),
  )).place(pr.repo);

  const directory = yield* Worktrees.checkout(
    pr.repo,
    full.branch,
    place,
    undefined,
    full.fork
      ? {
          from: {
            ref: `refs/pull/${full.number}/head`,
            as: `pull/${full.number}`,
          },
        }
      : {},
  );

  const options = { cwd: directory, trusted };

  const target: Target = {
    branch: full.branch,
    remote:
      full.fork && full.headRepo !== null
        ? forkUrl(
            (yield* git(["remote", "get-url", "origin"], options)).trim(),
            pr.repo,
            full.headRepo,
          )
        : "origin",
  };

  if (yield* usesMise(directory))
    yield* run("mise", ["trust"], { cwd: directory, trusted: "" });

  return { directory, options, target };
});

/**
 * Merge a held commit onto the worktree's tip. One that's gone or no longer
 * applies is undone, and says why.
 */
export const mergeHeld = Effect.fnUntraced(function* (
  commit: string,
  options: Options,
) {
  return yield* git(["merge", "--no-edit", commit], options).pipe(
    Effect.as(Option.none<string>()),
    Effect.catch((error) =>
      git(["merge", "--abort"], options).pipe(
        Effect.ignore,
        Effect.as(
          Option.some(error instanceof Error ? error.message : String(error)),
        ),
      ),
    ),
  );
});

/** Fix what came in on the claimed pull request. */
const fix = Effect.fnUntraced(function* (claim: Api.ShepherdClaim) {
  const settings = yield* Settings.load();
  const opencode = settings.heal?.opencode ?? "opencode2";
  const minutes = settings.heal?.sessionMinutes ?? 30;
  const { pr, events } = claim;
  const number = pr.number ?? 0;
  const name = nameOf(pr);
  const full = yield* PullRequests.read(pr.repo, number);

  const nothing = {
    failed: false,
    row: null,
    outcome: null,
    commit: null,
    pushed: false,
    evidence: null,
  } as const;

  if (full.state !== "OPEN")
    return {
      ...nothing,
      summary: `${name} ${full.state === "MERGED" ? "merged" : "closed"} before the fix`,
    } satisfies Api.ShepherdFixResult;

  // A fork's branch can only be pushed to by its owner, or by the base
  // repository's maintainers when the fork lets them
  const forkOwner = full.headRepo?.split("/")[0]?.toLowerCase();

  const blocked = !full.fork
    ? null
    : full.headRepo === null
      ? "Its fork is gone, so there's nowhere to push"
      : !full.maintainersCanPush && forkOwner !== full.viewer.toLowerCase()
        ? `${full.headRepo} doesn't let maintainers push to its branch`
        : null;

  if (blocked !== null)
    return {
      ...nothing,
      summary: `${name}: ${blocked}`,
      stop: blocked,
    } satisfies Api.ShepherdFixResult;

  const { directory, options, target } = yield* prepare(pr, full);
  const start = yield* headOf(options);

  // Only a stack's own pull request is a layer to its agent and its rebase
  const stack = yield* PullRequests.stackOf(pr.repo, full).pipe(
    Effect.tapCause((cause) =>
      RunLog.warn(`${name}: couldn't read its stack: ${pretty(cause)}`),
    ),
    Effect.orElseSucceed(() => PullRequests.alone(full)),
  );

  if (stack.layers.length > 1)
    yield* RunLog.info(
      `${name}: layer ${stack.layers.findIndex((layer) => layer.number === full.number) + 1} of ${stack.layers.length} in a stack on ${stack.trunk}`,
    );

  const done: Array<string> = [];
  let base: Base = "current";
  let synced = false;
  let pausedAt: Paused | null = null;
  let row = codeRow;
  const branches = stack.layers.map((layer) => layer.branch);
  const stacked = !full.fork && branches.length > 1;

  // Every layer as GitHub has it, as the stack goes up whole at the end
  if (stacked) {
    yield* detach(options);

    for (const branch of branches) yield* matchOrigin(branch, options);

    yield* git(["checkout", "--quiet", "--detach", full.branch], options);
  }

  // Code first: the base, then the formatter for a failed format check
  if (
    events.some(
      (event) => event.kind === "conflict" || event.kind === "base",
    ) ||
    full.mergeState === "BEHIND"
  ) {
    const updated = yield* updateBase(full, options, stack);

    // Only a stack fixed whole has its agent check a rebase that changed
    // what a layer does; one layer alone stops on it, as GitHub had it
    if (updated instanceof StackJudged) {
      yield* detach(options);

      for (const branch of branches) yield* matchOrigin(branch, options);
    }

    if (updated instanceof StackStopped || updated instanceof StackJudged) {
      const why =
        updated instanceof StackJudged
          ? `${updated.why}. Nothing was pushed`
          : updated.why;

      yield* RunLog.warn(`${name}: ${why}`);

      return {
        ...nothing,
        summary: `${name}: ${why}`,
        stop: why,
      } satisfies Api.ShepherdFixResult;
    }

    if (isPaused(updated)) {
      base = "rebase";
      pausedAt = updated;
    } else if (updated === "conflict") base = "conflict";
    else if (updated === "rebase-conflict") base = "rebase";
    else if (updated === "synced") {
      synced = true;
      done.push(`rebased the stack onto ${stack.trunk}`);
    } else if (updated === "lockfiles") {
      row = lockfileRow;
      done.push(`merged ${full.base} in, installing again for its lockfiles`);
    } else if ((yield* headOf(options)) !== start)
      done.push(`merged ${full.base} in`);
  }

  const formatEvents = events.filter(
    (event) => event.kind === "check" && /format|prettier/i.test(event.title),
  );

  if (formatEvents.length > 0) {
    const formatted = yield* format(options).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't run the formatter: ${pretty(cause)}`).pipe(
          Effect.as(Option.none<boolean>()),
        ),
      ),
    );

    if (Option.isSome(formatted) && formatted.value) done.push("formatted it");
  }

  const afterCode = yield* headOf(options);

  // A stack's layers above take what code added on top of the rebase, so
  // what goes up at the end is in step
  if (stacked && synced) {
    yield* stepUp(branches, options, { branch: full.branch, tip: afterCode });
    yield* git(["checkout", "--quiet", "--detach", afterCode], options);
  }

  // What code alone did, to push at the end whatever the agent's fix comes to
  const coded = stacked && synced ? yield* localTips(branches, options) : null;

  const settledByCode = new Set([
    ...(base === "current" && done.length > 0
      ? events
          .filter((event) => event.kind === "conflict" || event.kind === "base")
          .map((event) => event.id)
      : []),
    ...(done.includes("formatted it")
      ? formatEvents.map((event) => event.id)
      : []),
  ]);

  const left = events.filter((event) => !settledByCode.has(event.id));
  const codeCommit = afterCode === start ? null : afterCode;

  // Everything goes up once, at the end: a stack's layers in one push, a lone
  // branch from its tip
  const pushCode = Effect.gen(function* () {
    if (coded !== null) return yield* pushStack(branches, options, coded);

    if (codeCommit === null) return false;

    yield* git(["checkout", "--quiet", "--detach", afterCode], options);
    yield* push(target, options);

    return true;
  });

  if (left.length === 0 && base === "current") {
    const pushed = yield* pushCode.pipe(unlessRefused(name, false));

    if (pushed)
      yield* RunLog.info(`${name}: pushed what code fixed: ${done.join(", ")}`);

    return {
      ...nothing,
      row,
      outcome: Rows.decide(pr.setting, row, { lines: 0, files: [] }).outcome,
      summary: `Code alone: ${done.join(", ") || "nothing to change"}`,
      from: start,
      commit: pushed ? afterCode : null,
      pushed,
      evidence: "No agent was needed",
    } satisfies Api.ShepherdFixResult;
  }

  // A held fix you sent back is what this fix starts from, unpushed, so it's
  // decided again with what the agent changes. On a stack it's reapplied on
  // its layer, as a merge would break the stack's straight line
  if (claim.carry !== null && stacked && base === "rebase")
    yield* RunLog.warn(
      `${name}: the fix you sent back waits until the stack's rebase is done, so the agent redoes it from your note`,
    );
  else if (claim.carry !== null && stacked) {
    const held = claim.carry;

    yield* detach(options);
    yield* carry(full.branch, held, [`origin/${stack.trunk}`], options).pipe(
      Effect.tap(({ how }) =>
        RunLog.info(
          how === "forward"
            ? `${name}: starting from the fix you sent back, ${held.slice(0, 7)}`
            : `${name}: the branch moved since the fix you sent back, so ${held.slice(0, 7)} is reapplied on it`,
        ),
      ),
      Effect.catch((error) =>
        RunLog.warn(
          `${name}: couldn't start from the fix you sent back, so the agent redoes it from your note: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    );
    yield* git(["checkout", "--quiet", "--detach", full.branch], options);
  } else if (claim.carry !== null) {
    const refused = yield* mergeHeld(claim.carry, options);

    yield* Option.match(refused, {
      onNone: () =>
        RunLog.info(
          `${name}: starting from the fix you sent back, ${claim.carry?.slice(0, 7) ?? ""}`,
        ),
      onSome: (why) =>
        RunLog.warn(
          `${name}: couldn't start from the fix you sent back, so the agent redoes it from your note: ${why}`,
        ),
    });
  }

  // The rest goes to an agent, in a copy of the session it was pushed from
  const pinned = settings.shepherd?.agent;
  const agent = pinned ?? settings.heal?.agents?.[0];

  const { session, from } = yield* sessionFor(
    pr,
    claim.session,
    opencode,
    agent,
    options,
  );

  // On the run, so its page and the Inbox's messages can open it
  yield* keepSession(session, options.cwd);

  const which = {
    fresh: "a new one",
    reused: "the copy earlier fixes used",
    copied: `a copy of ${pr.session ?? "its session"}`,
  }[from];

  yield* RunLog.info(
    `${name}: the agent works in session ${session} (${which})`,
  );

  const prompt = promptFor({
    pr,
    full,
    events: left,
    directory,
    from,
    base,
    paused: pausedAt,
    stack,
    writeUp: from === "fresh" ? yield* writeUp(pr, full, options) : null,
    suggested: yield* Suggest.suggest(left, settings.heal?.decisions, opencode),
    notes: `${yield* Notes.prompt([pr.repo])}\n\n${Wiki.prompt([`repos/${pr.repo}`])}`,
    steward: yield* stewardOf(directory),
    minutes,
  });

  // The agent runs on its own; the lane is free for the next fix meanwhile
  yield* Lane.release;

  const ran = yield* run(
    opencode,
    [
      "run",
      "--auto",
      "--session",
      session,
      "--title",
      `Shepherd ${name}`,
      // Moves a copy of your session onto it too, for this and later fixes
      ...(pinned === undefined ? [] : ["--model", modelName(pinned)]),
      prompt,
    ],
    options,
  ).pipe(
    Effect.as("done" as const),
    Effect.catch((error) =>
      RunLog.warn(
        `The agent stopped: ${error instanceof Error ? error.message : String(error)}`,
      ).pipe(Effect.as("blocked" as const)),
    ),
    Effect.timeoutOption(`${minutes} minutes`),
    Effect.map(Option.getOrElse(() => "timeout" as const)),
  );

  // Whole, as the Row, Stop and Item lines come at its end
  const said = yield* lastWords(opencode, session, options, null).pipe(
    Effect.orElseSucceed(() => null),
  );

  // A copy of your session keeps its model unless `shepherd.agent` is set, so
  // it's read back
  const model = yield* sessionModel(opencode, session, options);

  yield* Notes.record(said, [pr.repo]);
  yield* Wiki.record(said);

  const stop = lineOf(said, "Stop");
  const evidence = lineOf(said, "Evidence");

  // A stack rebase the agent didn't finish is undone, and the fix failed
  const rebasing = base === "rebase" && (yield* paused(options));

  if (rebasing) {
    yield* abort(options);
    yield* detach(options);
    yield* RunLog.warn(`${name}: the agent left the stack's rebase unfinished`);

    return {
      ...nothing,
      failed: stop === null,
      summary: said ?? "The agent left the stack's rebase unfinished",
      stop,
      fork: session,
      agent: model,
    } satisfies Api.ShepherdFixResult;
  }

  const head = yield* headOf(options);
  const madeChanges = head !== afterCode;

  if ((yield* git(["status", "--porcelain"], options)).trim() !== "")
    yield* RunLog.warn(
      "The agent left changes it didn't commit, which aren't pushed",
    );

  const decided = Rows.decide(
    pr.setting,
    lineOf(said, "Row"),
    madeChanges ? yield* sizeOf(afterCode, options) : { lines: 0, files: [] },
  );

  if (decided.raised)
    yield* RunLog.info(
      `${name}: the rules hold the fix to "${decided.row}", stricter than the agent's pick`,
    );

  const pushes =
    madeChanges && Domain.outcomeRank[decided.outcome] < Domain.outcomeRank.ask;

  // A stack goes up whole, in one push, with every layer above in step; one
  // GitHub refuses leaves the fix for the next, which starts from what's there
  const went = !pushes
    ? false
    : yield* Effect.gen(function* () {
        if (stacked && base === "rebase")
          yield* stepUp(
            branches,
            options,
            undefined,
            yield* originTips(branches, options),
          );
        else if (stacked)
          yield* stepUp(branches, options, { branch: full.branch, tip: head });
        else {
          yield* push(target, options);

          return true;
        }

        return yield* pushStack(branches, options).pipe(Effect.as(true));
      }).pipe(unlessRefused(name, false));

  if (madeChanges && !pushes) {
    // Held for approval: kept by a ref, as the worktree is reset by the next fix
    yield* git(
      ["update-ref", `refs/upkeep/shepherd/${worktreeId(pr)}/${head}`, head],
      options,
    );
    yield* RunLog.info(
      `${name}: holding ${head.slice(0, 7)}, as "${decided.row}" is ${decided.outcome} under ${pr.setting}`,
    );
  }

  // What code did goes up even when the agent's fix is held
  const codePushed =
    !pushes &&
    base !== "rebase" &&
    (yield* pushCode.pipe(unlessRefused(name, false)));

  if (base === "rebase" || stacked) yield* detach(options);

  // A conflict GitHub reports that nothing here settled would otherwise go
  // quiet, as it's only raised again once the branch moves
  const unsettled =
    !madeChanges &&
    codeCommit === null &&
    left.some((event) => event.kind === "conflict");

  if (unsettled && stop === null)
    yield* RunLog.warn(
      `${name}: GitHub says it conflicts, but the fix changed nothing, so it stops for you`,
    );

  const stopped =
    stop ??
    (unsettled
      ? `GitHub says it conflicts with ${full.base}, but the fix found nothing to change${full.base === full.defaultBranch ? "" : ". In a stack, GitHub tests the merge against the trunk through every pull request below it"}`
      : null);

  const failed =
    (ran !== "done" && stopped === null && !madeChanges) || (pushes && !went);

  // What it says on GitHub goes once the fix is up; a held one waits for you
  const talk = Talk.parse(said, left);

  if (went && talk.length > 0) yield* Talk.perform(pr, left, talk);

  const closing =
    said ??
    (ran === "timeout"
      ? `The agent ran out of its ${minutes} minutes`
      : "The agent stopped without a summary");

  return {
    failed,
    row: decided.row,
    outcome: decided.outcome,
    summary: [
      ...(done.length > 0 ? [`Code alone: ${done.join(", ")}.`] : []),
      ...(pushes && !went
        ? ["GitHub refused the push, as the branch moved there meanwhile."]
        : []),
      closing,
    ].join("\n\n"),
    from: madeChanges ? afterCode : start,
    commit: madeChanges ? head : codeCommit,
    pushed: went || codePushed,
    evidence,
    agent: model,
    stop: stopped,
    fork: session,
    talk,
    talked: went,
  } satisfies Api.ShepherdFixResult;
});

/** A fix's result as the server takes it, whichever way it ended. */
const asResult = <E, R>(
  fixing: Effect.Effect<Api.ShepherdFixResult, E, R>,
): Effect.Effect<Api.ShepherdFixResult, E, R> => fixing;

/**
 * A stack that can't be pushed as one, as it isn't a GitHub stack or it's on
 * a fork, fixed one pull request at a time in the same run: each with events,
 * the claimed one first, so nothing it took waits on a fix that never comes.
 */
const oneByOne = Effect.fnUntraced(function* (claim: Api.ShepherdClaim) {
  const taken = [
    ...claim.stack.filter((layer) => layer.pr.id === claim.pr.id),
    ...claim.stack.filter(
      (layer) => layer.pr.id !== claim.pr.id && layer.events.length > 0,
    ),
  ];

  const results = yield* Effect.forEach(taken, (layer) =>
    asResult(
      fix({
        pr: layer.pr,
        events: layer.events,
        carry: layer.carry,
        session: layer.pr.id === claim.pr.id ? claim.session : null,
        stack: [layer],
      }),
    ).pipe(Effect.map((result) => ({ layer, result }))),
  );

  const [first] = results;

  if (first === undefined)
    return {
      failed: false,
      row: null,
      outcome: null,
      summary: "Nothing to fix",
      commit: null,
      pushed: false,
      evidence: null,
    } satisfies Api.ShepherdFixResult;

  const lead = first.result;

  return {
    failed: lead.failed,
    row: lead.row,
    outcome: lead.outcome,
    summary: lead.summary,
    from: lead.from ?? null,
    commit: lead.commit,
    pushed: lead.pushed,
    evidence: lead.evidence,
    agent: lead.agent ?? null,
    stop: lead.stop ?? null,
    fork: lead.fork ?? null,
    talked: lead.talked ?? false,
    talk: results.flatMap(({ result }) => result.talk ?? []),
    layers: results.map(({ layer, result }) => ({
      pr: layer.pr.id,
      from: result.from ?? null,
      commit: result.commit,
      pushed: result.pushed,
      stop: result.stop ?? null,
    })),
  } satisfies Api.ShepherdFixResult;
});

/**
 * Fix a whole stack in one go, in the claimed pull request's worktree: every
 * Shepherd pull request in it, with everything that came in on each, so the
 * agent fixes each thing on the layer it belongs to. Code brings the stack up
 * to date with its trunk first. After the agent, every layer has to be in
 * step with the one below, rebased by hand when it isn't, and the stack is
 * decided once, by its strictest row, then pushed in one go or held whole.
 * One on a fork is fixed one pull request at a time.
 */
const fixStack = Effect.fnUntraced(function* (claim: Api.ShepherdClaim) {
  const settings = yield* Settings.load();
  const opencode = settings.heal?.opencode ?? "opencode2";
  const minutes = settings.heal?.sessionMinutes ?? 30;
  const lead = claim.pr;
  const name = `${nameOf(lead)}'s stack`;

  const nothing = {
    failed: false,
    row: null,
    outcome: null,
    commit: null,
    pushed: false,
    evidence: null,
  } as const;

  const read = yield* Effect.forEach(claim.stack, (layer) =>
    PullRequests.read(layer.pr.repo, layer.pr.number ?? 0).pipe(
      Effect.map((full) => ({ ...layer, full })),
    ),
  );

  // A merged layer is gh stack's to skip; only the open ones are fixed
  const layers = read.filter((layer) => layer.full.state === "OPEN");
  const leading = layers.find((layer) => layer.pr.id === lead.id);
  const [bottom] = layers;

  if (leading === undefined || bottom === undefined)
    return {
      ...nothing,
      summary: `${nameOf(lead)} merged or closed before the fix`,
    } satisfies Api.ShepherdFixResult;

  if (layers.length < 2 || layers.some((layer) => layer.full.fork))
    return yield* oneByOne(claim);

  // One worktree for the stack, whichever of its pull requests a fix is for
  const { directory, options } = yield* prepare(bottom.pr, bottom.full);

  yield* detach(options);

  for (const layer of layers) yield* matchOrigin(layer.full.branch, options);

  // The trunk too, as what it brings in never counts toward a fix's size
  yield* git(
    [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${bottom.full.base}:refs/remotes/origin/${bottom.full.base}`,
    ],
    options,
  );

  const branches = layers.map((layer) => layer.full.branch);

  const stack: PullRequests.Stack = {
    trunk: bottom.full.base,
    layers: layers.map(({ full }) => ({
      number: full.number,
      title: full.title,
      branch: full.branch,
    })),
  };

  const tips = (of: typeof layers) =>
    Effect.forEach(of, (layer) =>
      tipOf(layer.full.branch, options).pipe(
        Effect.map((sha) => [layer.pr.id, sha] as const),
      ),
    ).pipe(Effect.map((each) => new Map(each)));

  const start = yield* tips(layers);

  yield* RunLog.info(
    `${name}: ${layers.length} pull requests, ${layers.reduce((count, layer) => count + layer.events.length, 0)} things to look at, at ${lead.setting}`,
  );

  // Code first: the whole stack up to date with its trunk
  const done: Array<string> = [];
  let base: Base = "current";
  let synced = false;
  let pausedAt: Paused | null = null;
  let judged: StackJudged | null = null;

  const everything = layers.flatMap((layer) => layer.events);

  if (
    everything.some(
      (event) => event.kind === "conflict" || event.kind === "base",
    ) ||
    layers.some((layer) => layer.full.mergeState === "BEHIND")
  ) {
    const updated = yield* updateBase(bottom.full, options, stack);

    if (updated instanceof StackStopped) {
      yield* RunLog.warn(`${name}: ${updated.why}`);

      return {
        ...nothing,
        summary: `${name}: ${updated.why}`,
        stop: updated.why,
      } satisfies Api.ShepherdFixResult;
    }

    if (isPaused(updated)) {
      base = "rebase";
      pausedAt = updated;
    } else if (updated instanceof StackJudged) {
      // Kept for the agent to check, as part of its fix
      base = "rebase";
      judged = updated;
      yield* RunLog.info(
        `${name}: ${updated.why}, so the agent checks the rebase`,
      );
    } else if (updated === "rebase-conflict") base = "rebase";
    else if (updated === "synced") {
      synced = true;
      done.push(`rebased the stack onto ${bottom.full.base}`);
    }
  }

  // A rebase left for the agent counts as its fix, so the branches count
  // from before it
  const afterCode = base === "rebase" ? start : yield* tips(layers);

  // What code alone did by branch, to push whatever the agent's fix comes to
  const coded = new Map(
    layers.flatMap((layer) => {
      const tip = afterCode.get(layer.pr.id);

      return tip === undefined ? [] : [[layer.full.branch, tip] as const];
    }),
  );

  // A held fix sent back goes on its layer's branch, unpushed, to go on from:
  // reapplied there when the stack moved since, with the layers above
  // brought back into step after
  if (base === "current") {
    const before = yield* localTips(branches, options);
    let carried = false;

    for (const layer of layers) {
      if (layer.carry === null) continue;

      const held = layer.carry;

      const applied = yield* carry(
        layer.full.branch,
        held,
        [`origin/${stack.trunk}`],
        options,
      ).pipe(
        Effect.catch((error) =>
          RunLog.warn(
            `${nameOf(layer.pr)}: couldn't start from the fix you sent back, so the agent redoes it from your note: ${error instanceof Error ? error.message : String(error)}`,
          ).pipe(Effect.as(null)),
        ),
      );

      if (applied === null) continue;

      carried = true;
      yield* RunLog.info(
        applied.how === "forward"
          ? `${nameOf(layer.pr)}: starting from the fix you sent back, ${held.slice(0, 7)}`
          : `${nameOf(layer.pr)}: the stack moved since the fix you sent back, so ${held.slice(0, 7)} is reapplied on it`,
      );
    }

    if (carried) yield* stepUp(branches, options, undefined, before);
  }

  // Settled by the rebase: bringing it up to date, and a conflict it cleared
  const left = everything.filter(
    (event) =>
      base !== "current" ||
      !(event.kind === "base" || (event.kind === "conflict" && synced)),
  );

  const layersOut = (
    heads: ReadonlyMap<string, string>,
    pushed: boolean,
  ): NonNullable<Api.ShepherdFixResult["layers"]> =>
    layers.map((layer) => {
      const before = start.get(layer.pr.id) ?? null;
      const coded = afterCode.get(layer.pr.id) ?? null;
      const now = heads.get(layer.pr.id) ?? null;
      const fixed = now !== null && now !== coded;
      const byCode = synced && coded !== before;

      return {
        pr: layer.pr.id,
        from: fixed ? coded : before,
        commit: fixed ? now : byCode ? coded : null,
        pushed: fixed ? pushed : byCode,
      };
    });

  if (left.length === 0 && base === "current") {
    const went = yield* pushStack(branches, options, coded).pipe(
      unlessRefused(name, null),
    );

    if (went === null)
      return {
        ...nothing,
        failed: true,
        summary: `${name}: GitHub refused the push, as a layer moved there meanwhile`,
      } satisfies Api.ShepherdFixResult;

    if (went)
      yield* RunLog.info(`${name}: pushed what code fixed: ${done.join(", ")}`);

    const out = layersOut(afterCode, false);
    const mine = out.find((layer) => layer.pr === lead.id);

    return {
      ...nothing,
      row: codeRow,
      outcome: Rows.decide(lead.setting, codeRow, { lines: 0, files: [] })
        .outcome,
      summary: `Code alone: ${done.join(", ") || "nothing to change"}`,
      from: mine?.from ?? null,
      commit: mine?.commit ?? null,
      pushed: mine?.pushed ?? false,
      evidence: "No agent was needed",
      layers: out,
    } satisfies Api.ShepherdFixResult;
  }

  // The rest goes to one agent, in a copy of the session the lead was pushed from
  const pinned = settings.shepherd?.agent;
  const agent = pinned ?? settings.heal?.agents?.[0];

  const { session, from } = yield* sessionFor(
    lead,
    claim.session,
    opencode,
    agent,
    options,
  );

  yield* keepSession(session, options.cwd);

  yield* RunLog.info(`${name}: the agent works in session ${session}`);

  const prompt = promptForStack({
    lead,
    layers: layers.map(({ pr, full }) => ({ pr, full })),
    trunk: bottom.full.base,
    events: left,
    directory,
    from,
    base,
    paused: pausedAt,
    judged,
    writeUp:
      from === "fresh" ? yield* writeUp(lead, leading.full, options) : null,
    suggested: yield* Suggest.suggest(left, settings.heal?.decisions, opencode),
    notes: `${yield* Notes.prompt([lead.repo])}\n\n${Wiki.prompt([`repos/${lead.repo}`])}`,
    steward: yield* stewardOf(directory),
    minutes,
  });

  yield* Lane.release;

  const ran = yield* run(
    opencode,
    [
      "run",
      "--auto",
      "--session",
      session,
      "--title",
      `Shepherd ${name}`,
      ...(pinned === undefined ? [] : ["--model", modelName(pinned)]),
      prompt,
    ],
    options,
  ).pipe(
    Effect.as("done" as const),
    Effect.catch((error) =>
      RunLog.warn(
        `The agent stopped: ${error instanceof Error ? error.message : String(error)}`,
      ).pipe(Effect.as("blocked" as const)),
    ),
    Effect.timeoutOption(`${minutes} minutes`),
    Effect.map(Option.getOrElse(() => "timeout" as const)),
  );

  // Whole, as the Row, Stop and Item lines come at its end
  const said = yield* lastWords(opencode, session, options, null).pipe(
    Effect.orElseSucceed(() => null),
  );

  const model = yield* sessionModel(opencode, session, options);

  yield* Notes.record(said, [lead.repo]);
  yield* Wiki.record(said);

  const stop = lineOf(said, "Stop");
  const evidence = lineOf(said, "Evidence");

  // A rebase the agent didn't finish is undone, and nothing it did counts
  const rebasing = yield* paused(options);

  if (rebasing) {
    yield* abort(options);
    yield* detach(options);
    yield* RunLog.warn(`${name}: the agent left a rebase unfinished`);

    return {
      ...nothing,
      failed: stop === null,
      summary: said ?? "The agent left a rebase unfinished",
      stop,
      fork: session,
      agent: model,
    } satisfies Api.ShepherdFixResult;
  }

  // The agent switches between layers, so it's left detached to hold none
  yield* detach(options);

  // Every layer has to hold the one below, or the stack can't go up as one
  const inStep = Effect.gen(function* () {
    const heads = yield* tips(layers);

    for (const [index, layer] of layers.entries()) {
      const below = layers[index - 1];

      if (
        below !== undefined &&
        !(yield* contains(
          heads.get(layer.pr.id) ?? "",
          heads.get(below.pr.id) ?? "",
          options,
        ))
      )
        return false;
    }

    return true;
  });

  if (!(yield* inStep)) {
    yield* RunLog.info(`${name}: bringing the layers into step`);
    yield* stepUp(branches, options, undefined, coded);
  }

  const stepped = yield* inStep;

  if ((yield* git(["status", "--porcelain"], options)).trim() !== "")
    yield* RunLog.warn(
      "The agent left changes it didn't commit, which aren't pushed",
    );

  const heads = yield* tips(layers);

  const changed = layers.filter(
    (layer) => heads.get(layer.pr.id) !== afterCode.get(layer.pr.id),
  );

  const madeChanges = changed.length > 0;

  // Only the agent's own commits count, on every layer together: not what
  // the trunk or the layer below brought in
  const trunk = `origin/${stack.trunk}`;

  const sizes = yield* Effect.forEach(changed, (layer) => {
    const index = layers.indexOf(layer);
    const below = layers[index - 1];

    return layerSize(
      afterCode.get(layer.pr.id) ?? "",
      below === undefined ? trunk : (afterCode.get(below.pr.id) ?? trunk),
      heads.get(layer.pr.id) ?? "",
      below === undefined ? trunk : (heads.get(below.pr.id) ?? trunk),
      options,
    );
  });

  const size = {
    lines: sizes.reduce((total, each) => total + each.lines, 0),
    files: [...new Set(sizes.flatMap((each) => each.files))],
  };

  const decided = Rows.decide(lead.setting, lineOf(said, "Row"), size);

  if (decided.raised)
    yield* RunLog.info(
      `${name}: the rules hold the fix to "${decided.row}", stricter than the agent's pick`,
    );

  const pushes =
    madeChanges &&
    stepped &&
    Domain.outcomeRank[decided.outcome] < Domain.outcomeRank.ask;

  // Everything goes up in one push: the agent's fix with what code did, or
  // only what code did when the fix is held. One GitHub refuses, as a layer
  // moved there meanwhile, leaves it all for the next fix
  const went = pushes
    ? yield* pushStack(branches, options).pipe(
        Effect.as(true),
        unlessRefused(name, false),
      )
    : false;

  if (!pushes && synced)
    yield* pushStack(branches, options, coded).pipe(unlessRefused(name, false));

  if (madeChanges && !pushes)
    // Held for approval: each layer kept by a ref, as the branches move on
    for (const layer of changed) {
      const head = heads.get(layer.pr.id) ?? "";

      yield* git(
        [
          "update-ref",
          `refs/upkeep/shepherd/${worktreeId(lead)}/${head}`,
          head,
        ],
        options,
      );
    }

  if (madeChanges && !pushes)
    yield* RunLog.info(
      stepped
        ? `${name}: holding ${changed.length} layers, as "${decided.row}" is ${decided.outcome} under ${lead.setting}`
        : `${name}: holding the fix, as its layers aren't in step`,
    );

  const stopped =
    stop ??
    (madeChanges && !stepped
      ? "The fix left the stack's layers out of step and they didn't rebase onto each other cleanly; bring them into step by hand"
      : null);

  const failed =
    (ran !== "done" && stopped === null && !madeChanges) || (pushes && !went);

  // What it says on GitHub goes once the fix is up, on each pull request
  const talk = Talk.parse(said, left);

  if (went)
    for (const layer of layers) {
      const mine = left.filter((event) => event.pr === layer.pr.id);
      const ids = new Set(mine.map((event) => event.id));
      const said = talk.filter((each) => ids.has(each.event));

      if (said.length > 0) yield* Talk.perform(layer.pr, mine, said);
    }

  const closing =
    said ??
    (ran === "timeout"
      ? `The agent ran out of its ${minutes} minutes`
      : "The agent stopped without a summary");

  const out = layersOut(heads, went);
  const mine = out.find((layer) => layer.pr === lead.id);

  return {
    failed,
    row: decided.row,
    outcome: decided.outcome,
    summary: [
      ...(done.length > 0 ? [`Code alone: ${done.join(", ")}.`] : []),
      ...(pushes && !went
        ? ["GitHub refused the push, as a layer moved there meanwhile."]
        : []),
      closing,
    ].join("\n\n"),
    from: mine?.from ?? null,
    commit: mine?.commit ?? null,
    pushed: mine?.pushed ?? false,
    evidence,
    agent: model,
    stop: stopped,
    fork: session,
    talk,
    talked: went,
    layers: out,
  } satisfies Api.ShepherdFixResult;
});

export const shepherdFix = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const claim = yield* reporter.shepherdClaim();

  if (claim === null)
    return yield* summary("No pull request is waiting for a fix");

  const name = nameOf(claim.pr);

  yield* RunLog.info(
    `${name}: ${claim.events.length} things to look at, at ${claim.pr.setting}`,
  );

  const result = yield* asResult(
    claim.stack.length > 1 ? fixStack(claim) : fix(claim),
  ).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(`${name}: the fix failed: ${pretty(cause)}`).pipe(
        Effect.as({
          failed: true,
          row: null,
          outcome: null,
          summary: `The fix failed: ${pretty(cause)}`,
          commit: null,
          pushed: false,
          evidence: null,
        } satisfies Api.ShepherdFixResult),
      ),
    ),
  );

  yield* reporter.shepherdFinish(result);

  yield* summary(
    result.failed
      ? `${name}: the fix failed, so what came in waits for the next one`
      : `${name}: ${result.outcome ?? "nothing to do"}${result.row === null ? "" : `, as "${result.row}"`}${result.pushed ? ", pushed" : result.commit === null ? "" : ", held for your approval"}${result.stop === undefined || result.stop === null ? "" : `; stopped: ${result.stop}`}`,
  );
});
