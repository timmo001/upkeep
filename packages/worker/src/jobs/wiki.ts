/**
 * The wiki job: the wiki's one writer. It takes the entries agents and you
 * sent, has an agent fold them into the wiki's pages in a checkout of its
 * private repository, following the format the wiki's README sets, then runs
 * that repository's checks, commits and pushes. The pattern is Karpathy's
 * LLM Wiki: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f
 */
import type { Domain } from "@upkeep/api";
import { Effect, Exit } from "effect";
import { reason } from "../Failure";
import { pushed, Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords } from "./agent";
import { run } from "./bump";
import { type Options, prepare, push, work } from "./worktree-agent";

type WikiSettings = NonNullable<Settings.Settings["wiki"]>;

/** The model a wiki run's agent works with, and for how long. */
const agentSettings = Effect.fnUntraced(function* (wiki: WikiSettings) {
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
    "File each entry below. For each one, read `index.md`, then update the pages of the sources it's about, or add one, and the page of every repository it names. Add a dated entry under Changes, record any decision under Decisions with its choices, the pick, why and its thread, keep `index.md` in step and append a line to `log.md`. An entry the pages already say, with nothing new, is only logged. Where an entry contradicts a page, say so on the page rather than quietly replacing it.",
    "",
    "The wiki holds facts about outside sources and decisions on them. Never write how agents should work: leave that out of the wiki, and say in your summary that you left it out.",
    "",
    "Run `mise run check` until it passes. Don't commit and don't push: the worker does. End with a short summary of the pages you changed, for someone reading it cold.",
    "",
    "## Entries",
    "",
    ...entries.map(shown).join("\n\n").split("\n"),
  ].join("\n");

/**
 * Commit whatever the agent changed since `base` as one commit, squashing any
 * it made itself. Null when it changed nothing.
 */
const commitAll = Effect.fnUntraced(function* (
  base: string,
  subject: string,
  options: Options,
) {
  yield* run("git", ["add", "--all"], options);

  if ((yield* run("git", ["status", "--porcelain"], options)).trim() !== "")
    yield* run(
      "git",
      ["commit", "--quiet", "--no-verify", "-m", subject],
      options,
    );

  const head = (yield* run("git", ["rev-parse", "HEAD"], options)).trim();

  if (head === base) return null;

  // An agent that committed despite being asked not to still lands as one
  yield* run("git", ["reset", "--quiet", "--soft", base], options);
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

/** File every entry waiting for the wiki. */
export const wiki = Effect.fnUntraced(function* () {
  const settings = (yield* Settings.load()).wiki;

  if (settings === undefined) {
    yield* RunLog.info("This worker keeps no wiki: it has no wiki.repo");

    return skipped;
  }

  const reporter = yield* Reporter;
  const entries = yield* reporter.claimWiki();

  if (entries.length === 0) return skipped;

  const ids = entries.map((entry) => entry.id);
  const folder = settings.path ?? "wiki";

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
    const commit = yield* commitAll(prepared.base, subject, prepared.options);

    if (commit !== null) {
      yield* push(settings.repo, prepared.branch, prepared.options);
      yield* pushed(settings.repo, commit, subject);
    }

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
