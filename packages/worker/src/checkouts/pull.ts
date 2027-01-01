/**
 * A pull request's facts, read where its folder is: for the card an agent
 * hands in, and again before an approved one is pushed or written. What's on
 * GitHub is asked of its API as the machine's own login, and the diff of git
 * in the folder. Nothing here writes to either.
 */
import {
  type PermissionCall,
  type PullAsk,
  type PullCard,
  type PullGathered,
  PullRefused,
} from "@upkeep/api/held/Schema";
import { maxPatchBytes } from "@upkeep/api/held/Schema";
import {
  boxesOf,
  callCard,
  changed,
  hiddenIn,
  localFiles,
} from "@upkeep/api/held/pull";
import { RepoSlug } from "@upkeep/api/ids";
import { Api, GitHub } from "@timmo001/effect-gh";
import {
  Cause,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  Struct,
} from "effect";
import { GitHubAccess } from "../runtime/GitHub.ts";
import * as Git from "./Git.ts";

const decodeSlug = Schema.decodeUnknownOption(RepoSlug);

const Ref = Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) });

export const Pull = Schema.Struct({
  number: Schema.Int,
  html_url: Schema.String,
  state: Schema.String,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({ ref: Schema.String }),
});

export type Pull = typeof Pull.Type;

export const refuse = (message: string) => new PullRefused({ message });

/** GitHub as the machine's own login: what it pushes and opens is the user's. */
export const asUser = Effect.gen(function* () {
  const access = yield* GitHubAccess;
  const client = yield* access.asUser();

  const read = <S extends Schema.Top>(endpoint: string, schema: S) =>
    Api.json({ endpoint, method: "GET" }, schema).pipe(
      Effect.provideService(GitHub, client),
    );

  return {
    client,
    /** The commit a branch is at, or nothing when it isn't there. */
    head: (repo: string, branch: string) =>
      read(
        `repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
        Ref,
      ).pipe(
        Effect.map(({ object }): string | undefined => object.sha),
        Effect.catchTag("GitHubHttpError", (error) =>
          error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
        ),
      ),
    pull: (repo: string, number: number) =>
      read(`repos/${repo}/pulls/${number}`, Pull),
    /** Every pull request from a head branch, closed ones too. */
    from: (repo: string, headRepo: string, branch: string) =>
      read(
        `repos/${repo}/pulls?head=${encodeURIComponent(`${headRepo.split("/")[0]}:${branch}`)}&state=all&per_page=30`,
        Schema.Array(Pull),
      ),
    token: (repo: RepoSlug) =>
      access.token({ repo, use: "read", asUser: true }),
  };
});

export const remote = (repo: string) => `https://github.com/${repo}.git`;

/** Git in an agent's folder, reading the objects as they are, never a `git replace` of them. */
export const inFolder = (cwd: string) => ({
  cwd,
  env: { GIT_NO_REPLACE_OBJECTS: "1" },
});

/** Whether `ancestor` is in `commit`'s history; a commit the folder doesn't have isn't. */
export const contains = Effect.fnUntraced(function* (
  folder: string,
  commit: string,
  ancestor: string,
) {
  const git = yield* Git.make;

  return (
    (yield* git.attempt(
      ["merge-base", "--is-ancestor", ancestor, commit],
      inFolder(folder),
    )).exitCode === 0
  );
});

/** What the pull request will show: `commit` against where it left the base branch. */
export const changeOf = Effect.fnUntraced(function* (
  folder: string,
  repo: RepoSlug,
  base: string,
  commit: string,
) {
  const git = yield* Git.make;
  const github = yield* asUser;
  const at = inFolder(folder);
  const tip = yield* github.head(repo, base);

  if (tip === undefined)
    return yield* refuse(`${repo} has no branch ${base} on GitHub`);

  const token = yield* github.token(repo);

  yield* git.run(
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      remote(repo),
      `refs/heads/${base}`,
    ],
    {
      ...at,
      ...(Option.isSome(token) && { token: token.value, onlyToken: true }),
    },
  );

  const found = yield* git.attempt(["merge-base", tip, commit], at);

  if (found.exitCode !== 0)
    return yield* refuse(`The commit shares no history with ${base}`);

  const mergeBase = found.stdout.trim();

  const listed = yield* git.run(
    ["log", "--reverse", "--format=%H%x09%s", `${mergeBase}..${commit}`],
    at,
  );

  const commits = commitsIn(listed);

  if (commits.length === 0)
    return yield* refuse(`The commit adds nothing to ${base}`);

  const range = [mergeBase, commit, "--"];

  const diff = yield* git.run(
    [
      "diff",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--submodule=short",
      ...range,
    ],
    at,
  );

  if (new TextEncoder().encode(diff).length > maxPatchBytes)
    return yield* refuse(
      "The diff is too big to show whole: use gh.pr_create, which asks",
    );

  // Binary files, and any the folder's attributes hide, have no counts
  const files = (yield* git.run(
    ["diff", "--numstat", "--no-renames", "-z", ...range],
    at,
  ))
    .split("\0")
    .filter((line) => line !== "")
    .map((line) => {
      const [added = "-", removed = "-", ...path] = line.split("\t");

      return {
        path: path.join("\t"),
        ...(added !== "-" && { added: Number(added) }),
        ...(removed !== "-" && { removed: Number(removed) }),
      };
    });

  return { mergeBase, commits, diff, files };
});

/** The repository's own pull request template on the base branch, or nothing. */
const templateOf = Effect.fnUntraced(function* (
  folder: string,
  commit: string,
) {
  const git = yield* Git.make;

  for (const file of [
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/pull_request_template.md",
    "PULL_REQUEST_TEMPLATE.md",
    "pull_request_template.md",
    "docs/pull_request_template.md",
  ]) {
    const found = yield* git.attempt(
      ["show", `${commit}:${file}`],
      inFolder(folder),
    );

    if (found.exitCode === 0) return found.stdout;
  }

  return "";
});

/**
 * What the head branch has that `commit` doesn't, for a card that asks because
 * of it: the commits and their change, left out when too big to show whole.
 */
export const othersOn = Effect.fnUntraced(function* (
  folder: string,
  headRepo: RepoSlug,
  branch: string,
  commit: string,
  head: string,
) {
  const git = yield* Git.make;
  const github = yield* asUser;
  const at = inFolder(folder);
  const token = yield* github.token(headRepo);

  yield* git.run(
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      remote(headRepo),
      `refs/heads/${branch}`,
    ],
    {
      ...at,
      ...(Option.isSome(token) && { token: token.value, onlyToken: true }),
    },
  );

  const listed = yield* git.run(
    ["log", "--reverse", "--format=%H%x09%s", `${commit}..${head}`],
    at,
  );

  const diff = yield* git.attempt(
    ["diff", "--no-color", `${commit}...${head}`, "--"],
    at,
  );

  return {
    commits: commitsIn(listed),
    ...(diff.exitCode === 0 &&
      new TextEncoder().encode(diff.stdout).length <= maxPatchBytes && {
        diff: diff.stdout,
      }),
  };
});

const commitsIn = (listed: string) =>
  listed
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha = "", ...subject] = line.split("\t");

      return { sha, subject: subject.join("\t") };
    });

/** The text exactly as it is in the file: not one byte lost or replaced. */
const textIn = Effect.fnUntraced(function* (ask: PullAsk) {
  if (ask.bodyFile === undefined) return ask.body;

  if (ask.body !== undefined)
    return yield* refuse("Give body or bodyFile, not both");

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.resolve(ask.folder ?? "/", ask.bodyFile);

  const bytes = yield* fs
    .readFile(file)
    .pipe(Effect.mapError(() => refuse(`Couldn't read ${file}`)));

  return yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => refuse(`${file} isn't UTF-8 text`),
  });
});

const checked = Effect.fnUntraced(function* (body: string | undefined) {
  if (body !== undefined && localFiles(body).length > 0)
    return yield* refuse(
      `Pictures and files aren't uploaded yet (${localFiles(body).join(", ")}): use gh.pr_create with attachments, which asks`,
    );
});

const boxed = Effect.fnUntraced(function* (
  body: string,
  lines: ReadonlyArray<number>,
) {
  const boxes = boxesOf(body, lines);

  return Result.isFailure(boxes) ? yield* refuse(boxes.failure) : boxes.success;
});

const open = Effect.fnUntraced(function* (ask: PullAsk) {
  const { folder, base, branch, title } = ask;
  const body = yield* textIn(ask);

  if (
    folder === undefined ||
    base === undefined ||
    branch === undefined ||
    title === undefined ||
    body === undefined
  )
    return yield* refuse(
      "To open a pull request give folder, base, branch, title, and body or bodyFile",
    );

  const git = yield* Git.make;
  const github = yield* asUser;
  const at = inFolder(folder);
  const headRepo = ask.headRepo ?? ask.repo;

  yield* checked(body);
  const boxes = yield* boxed(body, ask.boxes ?? []);

  for (const name of [base, branch])
    if (
      (yield* git.attempt(["check-ref-format", `refs/heads/${name}`], at))
        .exitCode !== 0
    )
      return yield* refuse(`${name} isn't a branch name`);

  const status = yield* git.attempt(["status", "--porcelain"], at);

  if (status.exitCode !== 0)
    return yield* refuse(`${folder} isn't a git checkout`);

  if (status.stdout.trim() !== "")
    return yield* refuse(
      `${folder} has uncommitted changes: commit or remove them first\n${status.stdout.slice(0, 500)}`,
    );

  const resolved = yield* git.attempt(
    [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ask.commit ?? "HEAD"}^{commit}`,
    ],
    at,
  );

  if (resolved.exitCode !== 0)
    return yield* refuse(`There's no commit ${ask.commit ?? "HEAD"} here`);

  const commit = resolved.stdout.trim();
  const change = yield* changeOf(folder, ask.repo, base, commit);
  const from = yield* github.head(headRepo, branch);

  if (
    from !== undefined &&
    from !== commit &&
    !(yield* contains(folder, commit, from))
  )
    return yield* refuse(
      `${headRepo}:${branch} is at ${from}, which ${commit.slice(0, 8)} doesn't contain. It's never overwritten: fetch it and build on it`,
    );

  const standing = (yield* github.from(ask.repo, headRepo, branch)).find(
    (pull) => pull.state === "open" && pull.base.ref === base,
  );

  if (standing !== undefined)
    return yield* refuse(
      `${standing.html_url} is already open from this branch: hand in an edit with number ${standing.number}`,
    );

  return {
    card: {
      repo: ask.repo,
      headRepo,
      branch,
      base,
      title,
      body,
      draft: ask.draft ?? false,
      boxes,
      shepherd: ask.shepherd ?? false,
      hidden: hiddenIn(
        title,
        body,
        yield* templateOf(folder, change.mergeBase),
      ),
      commit,
      mergeBase: change.mergeBase,
      ...(from !== undefined && { from }),
      files: change.files,
    } satisfies PullCard,
    commits: change.commits,
    diff: change.diff,
  };
});

const edit = Effect.fnUntraced(function* (ask: PullAsk, number: number) {
  const github = yield* asUser;
  const given = yield* textIn(ask);

  yield* checked(given);

  const pull = yield* github.pull(ask.repo, number);

  const before = {
    title: pull.title,
    body: pull.body ?? "",
    base: pull.base.ref,
  };

  const after = {
    title: ask.title ?? before.title,
    body: given ?? before.body,
    base: ask.base ?? before.base,
  };

  // Ticking the user's boxes is a change of its own
  if (changed(before, after).length === 0 && (ask.boxes?.length ?? 0) === 0)
    return yield* refuse(`${pull.html_url} already reads like that`);

  if (
    after.base !== before.base &&
    (yield* github.head(ask.repo, after.base)) === undefined
  )
    return yield* refuse(`${ask.repo} has no branch ${after.base} on GitHub`);

  return {
    card: {
      repo: ask.repo,
      number,
      headRepo: RepoSlug.make(pull.head.repo?.full_name ?? ask.repo),
      branch: pull.head.ref,
      ...after,
      before,
      draft: false,
      boxes: yield* boxed(after.body, ask.boxes ?? []),
      shepherd: false,
      hidden: hiddenIn(after.title, after.body),
    } satisfies PullCard,
    commits: [],
    diff: "",
  };
});

/** Reads a hand-in, or says in words why it can't be taken. */
const Compared = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      commit: Schema.Struct({ message: Schema.String }),
    }),
  ),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        additions: Schema.Int,
        deletions: Schema.Int,
        patch: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

/** How long a card for an agent's own call waits on GitHub. */
const callBudget = "20 seconds";

/**
 * What a `gh.pr_create` will show: its commit against the base, both as GitHub
 * has them, so nothing of the agent's folder is read.
 */
const opened = Effect.fnUntraced(function* (
  call: PermissionCall & { readonly tool: "pr_create" },
  card: PullCard,
) {
  const github = yield* asUser;

  const owner =
    call.headRepo === call.repo ? "" : `${call.headRepo.split("/")[0]}:`;

  const request = {
    endpoint: `repos/${call.repo}/compare/${call.base.split("/").map(encodeURIComponent).join("/")}...${owner}${call.headSha}`,
    method: "GET" as const,
  };

  const [compared, diff] = yield* Effect.all(
    [
      Api.json(request, Compared),
      // GitHub refuses the diff of a big change, and its commits still show
      Effect.result(
        Api.text({
          ...request,
          headers: { accept: "application/vnd.github.diff" },
        }),
      ),
    ],
    { concurrency: 2 },
  ).pipe(Effect.provideService(GitHub, github.client));

  const shown =
    Result.isSuccess(diff) &&
    new TextEncoder().encode(diff.success).length <= maxPatchBytes;

  return {
    card: Struct.assign(card, {
      mergeBase: compared.merge_base_commit.sha,
      files: (compared.files ?? []).map((file) => ({
        path: file.filename,
        ...((file.patch !== undefined ||
          file.additions + file.deletions > 0) && {
          added: file.additions,
          removed: file.deletions,
        }),
      })),
      ...(!shown && {
        noDiff: Result.isFailure(diff)
          ? noDiff(diff.failure.message)
          : noDiff("it's over 2 MiB"),
      }),
    }),
    commits: compared.commits.map((each) => ({
      sha: each.sha,
      subject: each.commit.message.split("\n", 1)[0] ?? "",
    })),
    diff: shown ? diff.success : "",
  } satisfies PullGathered;
});

const noDiff = (why: string) => `There's no diff to show: ${why}`;

/** The head an edited pull request comes from, which the call doesn't say. */
const edited = Effect.fnUntraced(function* (number: number, card: PullCard) {
  const github = yield* asUser;
  const { head } = yield* github.pull(card.repo, number);

  return {
    card: Struct.assign(card, {
      headRepo: Option.getOrElse(
        decodeSlug(head.repo?.full_name),
        () => card.headRepo,
      ),
      branch: head.ref,
    }),
    commits: [],
    diff: "",
  } satisfies PullGathered;
});

/**
 * The card of an agent's own call. It never fails: when GitHub can't be read
 * in time, the card holds the whole text and says why there's no diff.
 */
export const gatherCall = (call: PermissionCall) => {
  const card = callCard(call);

  return Effect.gen(function* () {
    return call.tool === "pr_create"
      ? yield* opened(call, card)
      : yield* edited(call.number, card);
  }).pipe(
    Effect.timeout(callBudget),
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);

      const why = Cause.isTimeoutError(error)
        ? `GitHub took longer than ${callBudget}`
        : Predicate.isError(error)
          ? error.message
          : String(error);

      return Effect.succeed({
        card:
          call.tool === "pr_create"
            ? Struct.assign(card, { noDiff: noDiff(why) })
            : card,
        commits: [],
        diff: "",
      } satisfies PullGathered);
    }),
  );
};

export const gather = (ask: PullAsk) =>
  Effect.gen(function* () {
    if ((ask.attachments?.length ?? 0) > 0)
      return yield* refuse(
        "Pictures and attachments aren't supported yet: use gh.pr_create, which asks",
      );

    if (/[\n\v\f\r\u0085\u2028\u2029]/.test(ask.title ?? ""))
      return yield* refuse(
        "The title has a line break: a pull request's title is one line",
      );

    const gathered: PullGathered =
      ask.number === undefined
        ? yield* open(ask)
        : yield* edit(ask, ask.number);

    return gathered;
  }).pipe(
    Effect.mapError((error) =>
      error instanceof PullRefused
        ? error
        : refuse(`Couldn't read it: ${error.message}`),
    ),
  );
