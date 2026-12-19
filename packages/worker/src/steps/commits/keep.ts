/**
 * Which commits the `commits-since` step keeps, a pure module: a commit is
 * left out when its author is a bot or an ignored actor, when it carries the
 * `Upkeep-Run` trailer (a run already logged it) or when every file it
 * touches is documentation or a lockfile; with `paths`, only commits that
 * touch a matching file stay. `plan` says what a cursor and a head mean: the
 * first run only seeds the cursor, so it never floods.
 */
import { Data } from "effect";
import { runOf } from "../../checkouts/trailer.ts";

export interface Commit {
  readonly sha: string;
  readonly subject: string;
  /** The whole message, for its trailers. */
  readonly message: string;
  readonly name: string;
  readonly email: string;
  readonly files: ReadonlyArray<string>;
}

export interface Options {
  readonly ignoreActors: ReadonlyArray<string>;
  /** Globs; only commits touching a matching file are kept. */
  readonly paths?: ReadonlyArray<string> | undefined;
}

/** The GitHub login an author's no-reply email names, when it names one. */
export const loginOf = (commit: Pick<Commit, "name" | "email">) => {
  const match = /^(?:\d+\+)?(.+)@users\.noreply\.github\.com$/i.exec(
    commit.email,
  );

  return match?.[1] ?? commit.name;
};

/** Whether the author is a bot, such as Renovate, Dependabot or Upkeep's own App. */
export const byBot = (commit: Pick<Commit, "name" | "email">) =>
  /\[bot\]/i.test(commit.name) || /\[bot\]/i.test(commit.email);

const lockfile =
  /(^|\/)(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock|mise\.lock|poetry\.lock|uv\.lock)$|\.lock$|-lock\.ya?ml$|(^|\/)\.mise\/locks\//;

const docs = /\.mdx?$|^docs\//i;

/** Whether a file is documentation or a lockfile, which says nothing a bug sweep reads. */
export const quietFile = (file: string) =>
  docs.test(file) || lockfile.test(file);

const matches = (pattern: string, file: string) =>
  new Bun.Glob(pattern).match(file);

/** Whether a commit stays for the agent to read. */
export const keep = (commit: Commit, options: Options) => {
  if (byBot(commit)) return false;

  const ignored = new Set(options.ignoreActors.map((who) => who.toLowerCase()));

  if (
    ignored.has(commit.name.toLowerCase()) ||
    ignored.has(loginOf(commit).toLowerCase())
  )
    return false;

  if (runOf(commit.message) !== undefined) return false;

  if (commit.files.every(quietFile)) return false;

  const { paths } = options;

  if (paths === undefined || paths.length === 0) return true;

  return commit.files.some((file) =>
    paths.some((pattern) => matches(pattern, file)),
  );
};

export type Plan = Data.TaggedEnum<{
  Seed: {};
  Quiet: {};
  Read: { readonly from: string };
}>;

export const Plan = Data.taggedEnum<Plan>();

/** What a cursor and the branch's head mean: the first run only seeds, a head that hasn't moved has nothing. */
export const plan = (cursor: string | undefined, head: string): Plan =>
  cursor === undefined
    ? Plan.Seed()
    : cursor === head
      ? Plan.Quiet()
      : Plan.Read({ from: cursor });

/** How many commits one finding carries, newest first. */
export const newest = 50;
