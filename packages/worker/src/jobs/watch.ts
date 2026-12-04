/**
 * The watch job: read the commits on each tracked repository's default branch
 * from the last 48 hours for the Activity page, which keeps each once, so it
 * shows what happened outside Upkeep's own runs. A branch that hasn't moved
 * since the last run isn't listed again, and READMEs are read conditionally,
 * so an unchanged repository costs no rate limit. It also reads each
 * repository's title from its README, and, when the worker opts in with its
 * `names` setting, the names to show them by, for the dashboard. `routine`,
 * whether a commit only moves versions, lockfiles, pins or tool versions, is
 * here for the commits runs push.
 */
import { Api } from "@timmo001/effect-gh";
import { Clock, Effect, Schema } from "effect";
import { reason } from "../Failure";
import * as GitHubApp from "../GitHubApp";
import * as Kept from "../Kept";
import * as Names from "../Names";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";

/** How far back each run looks; Activity skips commits it has. */
const lookbackHours = 48;

const Commit = Schema.Struct({
  sha: Schema.String,
  html_url: Schema.String,
  commit: Schema.Struct({
    message: Schema.String,
    committer: Schema.NullOr(Schema.Struct({ date: Schema.String })),
  }),
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  parents: Schema.Array(Schema.Struct({ sha: Schema.String })),
});

export const CommitFiles = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      filename: Schema.String,
      patch: Schema.optionalKey(Schema.String),
    }),
  ),
});

/** A file a commit touched, and its diff when GitHub sends one. */
export interface Touched {
  readonly filename: string;
  readonly patch?: string;
}

const lockfile =
  /(^|\/)(bun\.lockb|package-lock\.json|npm-shrinkwrap\.json|go\.sum)$|\.lock$|-lock\.ya?ml$|(^|\/)\.mise\/locks\//;

const toolFile =
  /(^|\/)(\.?mise\.toml|mise\/config\.toml|\.tool-versions|tooling\.ya?ml|renovate\.json5?|\.renovaterc(\.json)?)$/;

/** Source code, which a bot's update never needs to touch. */
const sourceFile =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|c|h|cc|cpp|cs|rb|php|qml|lua|sh|bash|zsh|fish|vue|svelte|astro|css|scss)$/;

/** A diff that only moves a submodule to another commit. */
const submoduleMove = (patch: string) =>
  changedLines(patch).every((line) => line.startsWith("Subproject commit "));

const workflow = /(^\.github\/workflows\/.+|(^|\/)action)\.ya?ml$/;

const manifest =
  /(^|\/)(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt)$/;

/** A changed line that only moves a version or a pin. */
const versionLine = [
  // package.json: "name": "^1.2.3"
  /^\s*"[^"]+":\s*"[^"]*",?\s*$/,
  // a workflow step's action pin: uses: owner/action@sha # v1
  /^\s*-?\s*uses:\s*\S+@\S+(\s*#.*)?$/,
  // Cargo.toml and pyproject.toml: name = "1.2", or name = { version = "1.2" }
  /^\s*[\w.-]+\s*=\s*("[^"]*"|\{[^}]*version[^}]*\})\s*,?\s*$/,
  // pyproject.toml lists: "name>=1.2",
  /^\s*"[\w.[\]-]+\s*[<>=~!]=?[^"]*",?\s*$/,
  // requirements files: name==1.2
  /^\s*[\w.[\]-]+\s*[<>=~!]=\s*[\w.*+!-]+\s*$/,
  // go.mod: require module v1.2.3
  /^\s*(require\s+)?\S+\s+v\S+(\s*\/\/.*)?$/,
];

/** The lines a diff adds or removes, without the file headers. */
const changedLines = (patch: string) =>
  patch
    .split("\n")
    .filter(
      (line) =>
        (line.startsWith("+") || line.startsWith("-")) &&
        !line.startsWith("+++") &&
        !line.startsWith("---"),
    )
    .map((line) => line.slice(1))
    .filter((line) => line.trim() !== "");

/**
 * Whether a commit is routine: every file it touched is a lockfile, a tool or
 * updater config, a submodule moved, or a manifest or workflow whose diff only
 * moves versions. A bot's commit, such as Renovate's or a release mirrored to
 * another repository, is routine unless it touches source code, since a code
 * change an update needs comes as a commit of its own.
 */
export const routine = (files: ReadonlyArray<Touched>, bot = false) =>
  files.length > 0 &&
  files.every(({ filename, patch }) => {
    if (bot) return !sourceFile.test(filename);

    if (lockfile.test(filename) || toolFile.test(filename)) return true;

    if (patch !== undefined && submoduleMove(patch)) return true;

    if (!workflow.test(filename) && !manifest.test(filename)) return false;

    // Without a diff, such as one too big for GitHub to send, it's not clear.
    if (patch === undefined) return false;

    return changedLines(patch).every((line) =>
      versionLine.some((pattern) => pattern.test(line)),
    );
  });

/** One repository's commits since `since`, leaving out merge commits. */
const commitsOf = (repo: string, since: string) =>
  Api.pages(
    {
      endpoint: `repos/${repo}/commits`,
      method: "GET",
      query: { since, per_page: 100 },
    },
    Schema.Array(Commit),
  ).pipe(
    Effect.map((pages) =>
      pages
        .flat()
        .filter((commit) => commit.parents.length <= 1)
        .map((commit) => ({ repo, commit })),
    ),
  );

/**
 * One repository's commits since `since`, read only when its default branch
 * moved since the last run, which a conditional read of its newest commit
 * tells for free. A read that fails is forgotten, so the next run tries it
 * in full again.
 */
const newCommitsOf = Effect.fnUntraced(function* (
  repo: string,
  since: string,
  kept: Kept.Kept,
) {
  const head = headOf(repo);

  const { changed } = yield* kept.get(head);

  if (!changed) return [];

  return yield* commitsOf(repo, since).pipe(
    Effect.tapCause(() => kept.forget(head)),
  );
});

/** The read of a repository's newest commit, which says whether it moved. */
const headOf = (repo: string) => ({
  endpoint: `repos/${repo}/commits`,
  query: { per_page: 1 },
});

/**
 * A README's first heading as plain text, such as `System Bridge`, without
 * images, badges or link markup. None when it has no heading.
 */
export const titleOf = (readme: string) => {
  const heading = readme
    .split("\n")
    .find((line) => /^#\s+\S/.test(line) || /^<h1[\s>]/i.test(line.trim()));

  if (heading === undefined) return null;

  const text = heading
    .replace(/^#\s+/, "")
    .replace(/<[^>]+>/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .trim();

  return text === "" ? null : text;
};

const Readme = Schema.Struct({ content: Schema.String });

/** A repository's title from its README, none when it has none to read. */
const readTitle = (repo: string, kept: Kept.Kept) =>
  kept.get({ endpoint: `repos/${repo}/readme` }).pipe(
    Effect.flatMap(({ value }) => Schema.decodeUnknownEffect(Readme)(value)),
    Effect.map(({ content }) => ({
      repo,
      title: titleOf(Buffer.from(content, "base64").toString("utf8")),
    })),
    Effect.catchCause(() => Effect.succeed({ repo, title: null })),
  );

/**
 * The names the `names` command gives the tracked repositories, matched
 * ignoring case. None without the setting, or when the command fails.
 */
const namesOf = Effect.fnUntraced(function* (repos: ReadonlyArray<string>) {
  const tracked = new Map(repos.map((repo) => [repo.toLowerCase(), repo]));

  return (yield* Names.listed).flatMap(({ github, name }) => {
    const repo = tracked.get(github?.toLowerCase() ?? "");

    return repo === undefined || name.trim() === ""
      ? []
      : [{ repo, name: name.trim() }];
  });
});

export const watch = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const repos = yield* reporter.repos();
  const login = yield* GitHubApp.login;
  const now = yield* Clock.currentTimeMillis;
  const kept = yield* Kept.make("watch", { onlyOnSuccess: true });

  const since = new Date(now - lookbackHours * 3_600_000).toISOString();

  yield* RunLog.info(
    `Reading the last ${lookbackHours} hours of commits in ${repos.length} repositories`,
  );

  const failed: Array<string> = [];

  const found = (yield* Effect.forEach(
    repos,
    (repo) =>
      newCommitsOf(repo, since, kept).pipe(
        Effect.catchCause((cause) =>
          RunLog.warn(`${repo}: ${reason(cause)}`).pipe(
            Effect.andThen(Effect.sync(() => failed.push(repo))),
            Effect.as([]),
          ),
        ),
      ),
    { concurrency: 4 },
  )).flat();

  // The Activity page lists each once, however often it's sent
  const added = yield* reporter.timeline(
    login,
    found.map(({ repo, commit }) => ({
      id: `commit:${repo.toLowerCase()}@${commit.sha}`,
      kind: "commit",
      action: "committed",
      repo,
      actor: commit.author?.login ?? null,
      at: Date.parse(commit.commit.committer?.date ?? "") || 0,
      title: commit.commit.message.split("\n")[0] ?? commit.sha,
      url: commit.html_url,
      subject: null,
    })),
  );

  // Titles change rarely, but reading them each run keeps a rename in step,
  // and an unchanged README costs nothing.
  yield* reporter.titles(
    yield* Effect.forEach(repos, (repo) => readTitle(repo, kept), {
      concurrency: 4,
    }),
  );

  const names = yield* namesOf(repos);

  if (names.length > 0) yield* reporter.names(names);

  yield* summary(
    `Added ${added} of ${found.length} commits to Activity${failed.length > 0 ? `, couldn't read ${failed.length} repositories` : ""}`,
  );

  // One repository GitHub won't answer for is left for the next run; none
  // answering is worth a heal.
  if (repos.length > 0 && failed.length === repos.length) {
    return yield* new WatchFailed({ count: failed.length });
  }
}, Effect.scoped);

class WatchFailed extends Schema.TaggedError<WatchFailed>()("WatchFailed", {
  count: Schema.Number,
}) {
  override get message() {
    return `Couldn't read the commits of any of the ${this.count} repositories`;
  }
}
