/**
 * The wiki job: the wiki's one writer. It takes the entries agents and you
 * sent, has an agent fold them into the wiki's pages in a checkout of its
 * private repository, following the format the wiki's README sets, then runs
 * that repository's checks, commits only the wiki's folder and pushes. The
 * pattern is Karpathy's
 * LLM Wiki: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f
 */
import type { Domain } from "@upkeep/api";
import { Effect, Exit, FileSystem } from "effect";
import { reason } from "../Failure";
import { session as keepSession, pushed, Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import * as Wiki from "../Wiki";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords } from "./agent";
import { run } from "./bump";
import { type Options, prepare, push, work } from "./worktree-agent";

export type WikiSettings = NonNullable<Settings.Settings["wiki"]>;

/** The model a wiki run's agent works with, and for how long. */
export const agentSettings = Effect.fnUntraced(function* (wiki: WikiSettings) {
  const settings = yield* Settings.load();
  const agent = wiki.agent ?? settings.heal?.agents?.[0];

  if (agent === undefined)
    return yield* new AgentFailed({
      message: "This worker has no wiki.agent or heal.agents in its settings",
    });

  return {
    agent,
    opencode: settings.heal?.opencode ?? "opencode2",
    minutes: wiki.sessionMinutes ?? 20,
  };
});

const shown = (entry: Domain.WikiEntry) =>
  [
    `### ${entry.about}`,
    "",
    entry.text,
    "",
    ...(entry.links.length === 0
      ? []
      : ["Links:", ...entry.links.map((link) => `- ${link}`), ""]),
    ...(entry.repos.length === 0
      ? []
      : [`Repositories: ${entry.repos.join(", ")}`, ""]),
    `Sent by ${entry.run === null ? (entry.session === null ? "the person" : `OpenCode session ${entry.session}`) : `Upkeep run ${entry.run}`}.`,
  ].join("\n");

/** What the agent is asked to do with the entries. */
const prompt = (folder: string, entries: ReadonlyArray<Domain.WikiEntry>) =>
  [
    `You keep the wiki in \`${folder}/\` of this checkout. Read \`${folder}/README.md\` first and follow it exactly: it sets the layout, each page's frontmatter and sections, and how \`index.md\` and \`log.md\` are kept.`,
    "",
    "File each entry below. For each one, read `index.md`, then update the pages of the sources it's about, or add one with the kind that fits it, and the page of every repository it names. A finding about a repository's own code goes in that repository's page, in the section it belongs to, or a topic page under it. Add a dated entry under Changes, record any decision under Decisions with its choices, the pick, why and its thread, keep `index.md` in step and append a line to `log.md`. Where an entry answers a `> [!TODO]` gap, write the answer in its place and remove the marker. An entry the pages already say, with nothing new, is only logged. Where an entry contradicts a page, say so on the page rather than quietly replacing it. Link every source and repository you mention with its wikilink.",
    "",
    "The wiki holds facts about codebases and the outside sources they use, and decisions on them. Never write how agents should work: leave that out of the wiki, and say in your summary that you left it out.",
    "",
    "Run `mise run check` until it passes. Don't commit and don't push: the worker does. End with a short summary of the pages you changed, for someone reading it cold.",
    "",
    "## Entries",
    "",
    ...entries.map(shown).join("\n\n").split("\n"),
  ].join("\n");

/**
 * Commit what the agent changed in the wiki's folder since `base` as one
 * commit, leaving out anything else, such as a lock file the checks' tools
 * rewrote. Null when it changed nothing there.
 */
export const commitWiki = Effect.fnUntraced(function* (
  base: string,
  folder: string,
  subject: string,
  options: Options,
) {
  // An agent that committed despite being asked not to still lands as one,
  // its changes kept in the working tree
  yield* run("git", ["reset", "--quiet", "--mixed", base], options);
  yield* run("git", ["add", "--all", "--", folder], options);

  const staged = yield* run(
    "git",
    ["diff", "--cached", "--name-only"],
    options,
  );

  if (staged.trim() === "") return null;

  yield* run(
    "git",
    ["commit", "--quiet", "--no-verify", "-m", subject],
    options,
  );

  return (yield* run("git", ["rev-parse", "HEAD"], options)).trim();
});

const titled = (entries: ReadonlyArray<Domain.WikiEntry>) => {
  const abouts = [...new Set(entries.map((entry) => entry.about))];
  const [first = "", ...rest] = abouts;

  return rest.length === 0 ? first : `${first} and ${rest.length} more`;
};

/** Send every page in the checkout's wiki folder to the server's search index. */
export const indexPages = Effect.fnUntraced(function* (
  folder: string,
  options: Options,
) {
  const fs = yield* FileSystem.FileSystem;

  const files = (yield* run("git", ["ls-files", "--", folder], options))
    .split("\n")
    .filter((file) => file.endsWith(".md") && file !== `${folder}/README.md`);

  const pages = yield* Effect.forEach(files, (file) =>
    fs
      .readFileString(`${options.cwd}/${file}`)
      .pipe(
        Effect.map((text) =>
          Wiki.pageOf(file.slice(folder.length + 1, -".md".length), text),
        ),
      ),
  );

  yield* (yield* Reporter).putWikiPages(pages);
  yield* RunLog.info(`Indexed ${pages.length} wiki pages`);

  return pages.length;
});

/** File every entry waiting for the wiki. */
export const wiki = Effect.fnUntraced(function* () {
  const settings = (yield* Settings.load()).wiki;

  if (settings === undefined) {
    yield* RunLog.info("This worker keeps no wiki: it has no wiki.repo");

    return skipped;
  }

  const reporter = yield* Reporter;
  const entries = yield* reporter.claimWiki();
  const folder = settings.path ?? "wiki";

  // Nothing to file: bring the search index up to the vault, which may have
  // been edited by hand
  if (entries.length === 0) {
    const prepared = yield* prepare(settings.repo, "wiki", "index");
    const count = yield* indexPages(folder, prepared.options);

    yield* Worktrees.discard(prepared.directory);

    return yield* summary(`Indexed ${count} wiki pages, with nothing to file`);
  }

  const ids = entries.map((entry) => entry.id);

  yield* RunLog.info(
    `Filing ${entries.length} ${entries.length === 1 ? "entry" : "entries"}: ${titled(entries)}`,
  );

  const filed = yield* Effect.gen(function* () {
    const setup = yield* agentSettings(settings);
    const prepared = yield* prepare(settings.repo, "wiki", ids[0] ?? "wiki");

    const session = yield* createSession(
      setup.opencode,
      setup.agent,
      prepared.options,
    );

    yield* RunLog.info(`Created OpenCode session ${session}`);
    yield* keepSession(session, prepared.directory);

    const stopped = yield* work(
      setup.opencode,
      session,
      `Wiki: ${titled(entries)}`,
      prompt(folder, entries),
      setup.minutes,
      prepared.options,
    );

    const said = yield* lastWords(
      setup.opencode,
      session,
      prepared.options,
    ).pipe(Effect.orElseSucceed(() => null));

    // The repository's own checks, the wiki's format among them
    yield* run("mise", ["install", "--quiet"], prepared.options);
    yield* run("mise", ["run", "check"], prepared.options);

    const subject = `wiki: file ${titled(entries)}`;

    const commit = yield* commitWiki(
      prepared.base,
      folder,
      subject,
      prepared.options,
    );

    if (commit !== null) {
      yield* push(settings.repo, prepared.branch, prepared.options);
      yield* pushed(settings.repo, commit, subject);
    }

    yield* indexPages(folder, prepared.options).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't index the wiki's pages: ${reason(cause)}`),
      ),
    );

    yield* Worktrees.discard(prepared.directory);

    return { commit, note: said ?? stopped };
  }).pipe(Effect.exit);

  if (Exit.isFailure(filed)) {
    const note = reason(filed.cause);

    yield* reporter.settleWiki({ ids, state: "failed", commit: null, note });

    return yield* new AgentFailed({
      message: `Couldn't file ${titled(entries)}: ${note}`,
    });
  }

  yield* reporter.settleWiki({
    ids,
    state: "filed",
    commit: filed.value.commit,
    note: filed.value.note,
  });

  return yield* summary(
    filed.value.commit === null
      ? `Filed ${titled(entries)}, which the wiki already said`
      : `Filed ${titled(entries)} as ${filed.value.commit.slice(0, 7)}`,
  );
});
