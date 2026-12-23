/**
 * The right column's and the Commits sheet's plain HTTP routes beside the RPC
 * group, so nothing in the protocol changes (as `/api/pull-requests` is). Each
 * takes a dashboard or CLI token; times are epoch milliseconds.
 *
 * - `GET commitsPath?coordinator=&repo=&before=&limit=&since=` answers a
 *   `CommitList`: the newest commits on the default branch of the
 *   coordinator's repositories (its remit and the repositories its open work
 *   is in, as the brief takes them, a folder entry of its remit read through
 *   that folder only), read from GitHub as the user, kept for a few minutes
 *   and read again when a push webhook lands. Each says whether it is live. In
 *   Upkeep's own repository that is judged against the build the server runs
 *   and each machine's; everywhere else a commit is only `pushed`. Every
 *   query is optional: with no `coordinator` the repositories are every active
 *   coordinator's, `repo` narrows them to one, `limit` (up to `commitsMost`)
 *   says how many, and `before` is a `next` from an earlier answer, asking for
 *   the commits after it; older pages are read from GitHub as they are asked
 *   for. `since` keeps only the commits made after it, and adds each
 *   repository's `ranges` to compare.
 * - `GET commitDetailPath?repo=&sha=` answers a `CommitDetail`: one commit of
 *   any repository the user can read, with its message, parents, standing and
 *   diff against its first parent. A commit never changes, so what GitHub gave
 *   is kept and asked for once; only its standing is worked out afresh.
 * - `GET commitComparePath?repo=&base=&head=` answers a `CommitCompare`: what
 *   `head` changes over `base`, as one diff. Between two full shas it is kept;
 *   with a branch or tag name it is read again after a minute.
 * - `GET catchUpPath?coordinator=` answers a `CatchUp`: what has happened for a
 *   coordinator since the point its user last pressed Caught up, put together
 *   from facts with no model. `PUT catchUpPath?coordinator=` moves that point
 *   to now and answers the same.
 *
 * A refused request answers `{ error }`: 400 for a query it can't read (such
 * as no coordinator named), 401 for no token or another scope, 404 for an
 * unknown coordinator or commit, 502 for GitHub being unreachable.
 */
import { Schema } from "effect";
import { CoordinatorId, RepoSlug } from "./ids.ts";
import { SemanticFile } from "./pull-requests.ts";

export const commitsPath = "/api/commits";
export const commitDetailPath = "/api/commits/detail";
export const commitComparePath = "/api/commits/compare";

/** A sha, branch or tag as git allows one to be named, with no `..` to walk out of an endpoint or be read as a range. */
export const isRef = (ref: string) =>
  ref.length <= 200 &&
  /^[^\s~^:?*[\\]+$/.test(ref) &&
  !ref.includes("..") &&
  !ref.split("/").some((part) => part === "" || /^\.+$/.test(part));

export const catchUpPath = "/api/catch-up/seen";

/** Upkeep's own repository, the one whose commits are marked against builds. */
export const upkeepRepo = RepoSlug.make("timmo001/upkeep");

/** How many commits of a repository are read, and kept, at most. */
export const commitsPerRepo = 100;

/** How many commits one answer lists, newest first, when `limit` isn't given. */
export const commitsListed = 40;

/** The most commits one answer lists. */
export const commitsMost = 50;

/**
 * Whether a commit is in use: `pushed` is only on GitHub's default branch
 * (every commit outside Upkeep's own repository); `not-live` is in Upkeep's
 * repository but not in the build the server runs; `live` is in it.
 */
export const Standing = Schema.Literals(["pushed", "not-live", "live"]);

export type Standing = typeof Standing.Type;

export const Commit = Schema.Struct({
  repo: RepoSlug,
  sha: Schema.NonEmptyString,
  /** The first line of its message. */
  subject: Schema.String,
  author: Schema.String,
  at: Schema.Number,
  /** Its page on GitHub. */
  url: Schema.NonEmptyString,
  standing: Standing,
  /** For a live commit: the version the server runs, which contains it. */
  build: Schema.optionalKey(Schema.String),
  /** For a live commit: the names of the connected machines whose build doesn't contain it yet. */
  behind: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

export interface Commit extends Schema.Schema.Type<typeof Commit> {}

/** The commits of one repository since a point, as a comparison: what its default branch was then, and its newest listed commit now. */
export const CommitRange = Schema.Struct({
  repo: RepoSlug,
  base: Schema.NonEmptyString,
  head: Schema.NonEmptyString,
  /** How many of the listed commits it covers. */
  commits: Schema.Int,
});

export interface CommitRange extends Schema.Schema.Type<typeof CommitRange> {}

export const CommitList = Schema.Struct({
  /** Newest first, at most `limit` (`commitsListed` by default). */
  commits: Schema.Array(Commit),
  /** What to ask `before` for the commits after these; missing when there are none. */
  next: Schema.optionalKey(Schema.NonEmptyString),
  /** With `since`: each repository's changes since then, as one comparison. */
  ranges: Schema.optionalKey(Schema.Array(CommitRange)),
  /** The repositories the commits are of, before `repo` narrowed them, for a filter by repository. */
  repos: Schema.Array(RepoSlug),
  /** How many of the commits read, listed or not, aren't on a machine yet. */
  notLive: Schema.Int,
  /** Repositories that couldn't be read, and why. */
  failed: Schema.Array(
    Schema.Struct({ repo: RepoSlug, reason: Schema.String }),
  ),
  at: Schema.Number,
});

export interface CommitList extends Schema.Schema.Type<typeof CommitList> {}

export const CommitDetail = Schema.Struct({
  repo: RepoSlug,
  /** The full sha. */
  sha: Schema.NonEmptyString,
  /** Its page on GitHub. */
  url: Schema.NonEmptyString,
  /** The whole message, subject first. */
  message: Schema.String,
  author: Schema.String,
  /** The author's picture, when GitHub knows their account. */
  avatar: Schema.NullOr(Schema.String),
  at: Schema.Number,
  /** The full sha of each parent; none for a first commit, two or more for a merge. */
  parents: Schema.Array(Schema.NonEmptyString),
  standing: Standing,
  build: Commit.fields.build,
  behind: Commit.fields.behind,
  additions: Schema.Int,
  deletions: Schema.Int,
  /** How many files `patch` names. */
  files: Schema.Int,
  /** It changes more files than the first 300, the only ones `patch` names. */
  more: Schema.Boolean,
  /** Against the first parent, at most 2 MiB; a file left out (binary, or too big) says why in its place. */
  patch: Schema.String,
  /** sem-jiff's semantic diff of some of the changed files it reads. */
  semantic: Schema.Array(SemanticFile),
});

export interface CommitDetail extends Schema.Schema.Type<typeof CommitDetail> {}

export const CommitCompare = Schema.Struct({
  repo: RepoSlug,
  /** The base and head as they were asked for: full shas, or branch or tag names. */
  base: Schema.NonEmptyString,
  head: Schema.NonEmptyString,
  /** Its page on GitHub. */
  url: Schema.NonEmptyString,
  /** How many commits `head` has that `base` hasn't. */
  total: Schema.Int,
  /** Those commits, newest first; fewer than `total` when GitHub didn't list them all. */
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.NonEmptyString,
      subject: Schema.String,
      author: Schema.String,
      at: Schema.Number,
    }),
  ),
  /** Of the files `patch` names. */
  additions: Schema.Int,
  deletions: Schema.Int,
  files: Schema.Int,
  /** It may change more files than the first 300, the only ones `patch` names. */
  more: Schema.Boolean,
  /** From where `head` left `base`, at most 2 MiB; a file left out says why in its place. */
  patch: Schema.String,
  semantic: Schema.Array(SemanticFile),
});

export interface CommitCompare extends Schema.Schema.Type<
  typeof CommitCompare
> {}

/**
 * What changed for a coordinator since `since`, the time its user last pressed
 * Caught up (a day ago until they first do, `seen` false): the commits that
 * landed and how many of them are live or not yet, the work that finished or
 * moved on, and the decisions answered. `live` and `notLive` only count the
 * commits judged against a build, so they are 0 for a coordinator whose
 * repositories aren't Upkeep's.
 */
export const CatchUp = Schema.Struct({
  coordinator: CoordinatorId,
  since: Schema.Number,
  seen: Schema.Boolean,
  commits: Schema.Int,
  live: Schema.Int,
  notLive: Schema.Int,
  finished: Schema.Int,
  moved: Schema.Int,
  answered: Schema.Int,
});

export interface CatchUp extends Schema.Schema.Type<typeof CatchUp> {}

/** A catch-up with nothing in it. */
export const isQuiet = (catchUp: CatchUp) =>
  catchUp.commits === 0 &&
  catchUp.finished === 0 &&
  catchUp.moved === 0 &&
  catchUp.answered === 0;
