/**
 * The wiki-survey job: an agent reads one repository whole, its code, docs,
 * docstrings, commits and pull requests, and writes what it found into the
 * wiki: the repository's page and topic pages under it, and a page for each
 * source it's built on, with a gap marked for everything it couldn't find.
 * An agent that stops early, or leaves the notes' checks failing, is sent
 * back to its session to finish while its time lasts. The `wiki` job then
 * fills those gaps as entries come in. It runs only when asked, as a survey
 * is a long agent session: by an agent after a change that reshapes a
 * repository, or by you, optionally with instructions as a head start. It
 * runs in a lane of its own, several repositories at a time, landing its
 * pages onto whatever the other surveys and filings pushed meanwhile.
 */
import { Catalogue, type Domain } from "@upkeep/api";
import { Clock, Effect, Path } from "effect";
import { reason } from "../Failure";
import {
  session as keepSession,
  listed,
  pushed,
  summary,
  trackedRepos,
} from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords } from "./agent";
import { run } from "./bump";
import {
  agentSettings,
  commitWiki,
  indexPages,
  land,
  sessionEnds,
  settleMinutes,
  type WikiSettings,
} from "./wiki";
import { type Options, sideBySide, work } from "./worktree-agent";

/**
 * What a head start says to the agent: start there, and still look around,
 * as what it names is where to begin rather than all there is.
 */
export const headStart = (instructions: string | undefined) =>
  instructions === undefined || instructions.trim() === ""
    ? []
    : [
        "",
        "You were given a head start:",
        "",
        ...instructions
          .trim()
          .split("\n")
          .map((line) => `> ${line}`),
        "",
        "Begin there, then keep going: gather the related details around it in the code, docs, history and the sources involved, and anything else the pages should say. It's where to start, not the whole of what to look at.",
      ];

/** What the agent is asked to do with the repository. */
export const prompt = (
  repo: string,
  code: string,
  folder: string,
  minutes: number,
  instructions?: string,
) =>
  [
    `You keep the wiki in \`${folder}/\` of the notes checkout here, and you're surveying ${repo}, checked out at \`${code}\`. Read \`${folder}/README.md\` first and follow it exactly: it sets the layout, each page's frontmatter and sections, how gaps are marked, and how \`index.md\` and \`log.md\` are kept.`,
    ...headStart(instructions),
    "",
    `Write down everything someone needs to know about ${repo} to work on it, and about everything it's built on. Read, in this order:`,
    "",
    "- Its README, `AGENTS.md`, docs folder and docs site, and any `tooling.yml`.",
    "- Its manifests and config: `package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, `mise.toml`, lock files, CI workflows, Dockerfiles and the like, for what it uses and how it's built, checked, released and deployed.",
    "- Its code: the entry points, each package or module, and the header comments and docstrings, for its layout, architecture and conventions.",
    `- Its history: \`git log\` in the checkout, and its merged pull requests and open issues with \`gh pr list --repo ${repo} --state merged --limit 50\` and \`gh issue list --repo ${repo}\`, for decisions, quirks and what's changing.`,
    "",
    `Then write \`${folder}/repos/${repo}.md\` with every section the README sets, keeping what's already there and correcting what's out of date. Split a part that needs more than a few paragraphs into a topic page under \`${folder}/repos/${repo}/\`, such as its architecture, a package or its release process, and link it from the repository's page. Under Uses, list every library, platform, spec, design system, tool and device it's built on or talks to, each linking its source page.`,
    "",
    `For each source it uses, read its page if there is one and add what ${repo} shows about it, or add a page: its own name as it writes it in \`source\`, such as \`GNU Stow\` rather than its slug, its official docs first in \`links\`, what it says now that matters here, and any quirk the code works around, citing the file. Add ${repo} to its \`repos\` and its Repos it touches. Look sources up at their official docs where the code alone doesn't say enough. Give a big source a topic page for the part ${repo} leans on, such as \`sources/effect/schema\`.`,
    "",
    "Cite where each fact came from: a file in the repository, a commit, a pull request or a source's docs. Where something should be known but you couldn't find it, mark it as a `> [!TODO]` gap where the answer belongs rather than guessing, so it's filled in as information comes in. Write facts about the code, never how agents should work.",
    "",
    `Set the repository page's \`checked\` to today and \`surveyed\` to the commit you read, keep \`index.md\` in step with every page you add, and append a \`survey\` entry to \`log.md\`. Edit nothing outside \`${folder}/\` and nothing in the surveyed checkout.`,
    "",
    `Run \`mise run check\` in the notes checkout until it passes. Don't commit and don't push: the worker does. You have ${minutes} minutes. End with a short summary of the pages you wrote and the gaps you left, for someone reading it cold.`,
    "",
    sessionEnds,
  ].join("\n");

/** How many times the agent is sent back to finish a survey. */
const followUps = 3;

/** Why the notes' checks fail, or null when they pass. */
const checkFailure = (options: Options) =>
  run("mise", ["run", "check"], options).pipe(
    Effect.as(null),
    Effect.catch((error) =>
      Effect.succeed(error instanceof Error ? error.message : String(error)),
    ),
  );

/** What the agent is told when it's sent back to finish. */
export const followUp = (
  wiki: string,
  stopped: string | null,
  failing: string | null,
  minutes: number,
) =>
  [
    stopped === null
      ? "Your survey isn't finished yet."
      : `Your survey stopped before it finished (${stopped.split("\n")[0] ?? ""}). The pages you wrote are still here.`,
    ...(failing === null
      ? []
      : [
          "",
          `\`mise run check\` in the notes checkout fails:`,
          "",
          "```text",
          failing,
          "```",
        ]),
    "",
    `Carry on where you left off: finish the pages, keep \`${wiki}/index.md\` in step with every page you added, append the \`survey\` entry to \`${wiki}/log.md\` if it isn't there, and run \`mise run check\` in the notes checkout until it passes. Don't commit and don't push. You have ${minutes} minutes. End with the short summary of the pages you wrote and the gaps you left.`,
  ].join("\n");

/** Survey one repository into the wiki, returning the commit it pushed or null. */
const survey = Effect.fnUntraced(function* (
  repo: string,
  settings: WikiSettings,
  instructions?: string,
) {
  const path = yield* Path.Path;
  const folder = settings.path ?? "wiki";
  const setup = yield* agentSettings(settings);
  const minutes = settings.surveyMinutes ?? 45;

  // The notes and the repository side by side in one folder the agent works
  // from, as it can't be asked to reach outside it
  const { folder: where, trusted, checkout } = yield* sideBySide("survey");
  const notes = yield* checkout(settings.repo);
  const code = yield* checkout(repo);

  const outcome = yield* Effect.gen(function* () {
    const base = (yield* run(
      "git",
      ["rev-parse", "HEAD"],
      notes.options,
    )).trim();

    const surveyed = (yield* run(
      "git",
      ["rev-parse", "--short", "HEAD"],
      code.options,
    )).trim();

    const options = { cwd: where, trusted };
    const session = yield* createSession(setup.opencode, setup.agent, options);

    yield* RunLog.info(
      `${repo}: surveying at ${surveyed} in OpenCode session ${session}`,
    );
    yield* keepSession(session, where);

    const started = yield* Clock.currentTimeMillis;
    const title = `Wiki survey: ${repo}`;
    const wiki = path.join(path.relative(where, notes.directory), folder);

    let stopped = yield* work(
      setup.opencode,
      session,
      title,
      prompt(
        repo,
        path.relative(where, code.directory),
        wiki,
        minutes,
        instructions,
      ),
      minutes,
      options,
    );

    yield* run("mise", ["install", "--quiet"], notes.options);

    // A survey is long, so a dropped connection or a failing check sends the
    // agent back to its own session to finish, while its time lasts, rather
    // than throwing away the pages it wrote
    for (let turn = 0; turn < followUps; turn++) {
      const failing = yield* checkFailure(notes.options);

      if (failing === null && stopped === null) break;

      const left = Math.floor(
        minutes - ((yield* Clock.currentTimeMillis) - started) / 60_000,
      );

      if (left < 3) break;

      yield* RunLog.info(
        `${repo}: sending the agent back to finish, with ${left} minutes left`,
      );

      stopped = yield* work(
        setup.opencode,
        session,
        title,
        followUp(wiki, stopped, failing, left),
        left,
        options,
      );
    }

    const said = yield* lastWords(setup.opencode, session, options).pipe(
      Effect.orElseSucceed(() => null),
    );

    // The notes' own checks, the wiki's format among them
    yield* run("mise", ["run", "check"], notes.options);

    const subject = `wiki: survey ${repo}`;
    const made = yield* commitWiki(base, folder, subject, notes.options);

    // Other surveys and filings push beside it, so it lands onto theirs
    const commit =
      made === null
        ? null
        : yield* land(
            settings.repo,
            notes,
            folder,
            path.relative(where, notes.directory),
            (text) =>
              work(
                setup.opencode,
                session,
                title,
                text,
                settleMinutes,
                options,
              ),
          );

    if (commit !== null) yield* pushed(settings.repo, commit, subject);

    yield* indexPages(folder, notes.options).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't index the wiki's pages: ${reason(cause)}`),
      ),
    );

    if (said !== null) yield* RunLog.info(said);

    return commit;
  }).pipe(Effect.ensuring(Worktrees.discard(where)));

  return outcome;
});

/**
 * Survey each repository in the run's scope into the wiki, or the one a
 * `wiki-survey` command names, with its instructions as a head start.
 */
export const wikiSurvey = Effect.fnUntraced(function* (
  command: Domain.Command | null,
) {
  const settings = (yield* Settings.load()).wiki;

  if (settings === undefined) {
    yield* RunLog.info("This worker keeps no wiki: it has no wiki.repo");

    return skipped;
  }

  const asked = command?.kind === "wiki-survey" ? command : null;
  const tracked = yield* trackedRepos(Catalogue.wikiSurvey.id);

  if (
    asked !== null &&
    !tracked.some((repo) => repo.toLowerCase() === asked.repo.toLowerCase())
  )
    return yield* new AgentFailed({
      message: `${asked.repo} isn't tracked for wiki-survey, so it wasn't surveyed`,
    });

  const repos = asked === null ? tracked : [asked.repo];

  if (repos.length === 0) return skipped;

  const surveyed: Array<string> = [];
  const unchanged: Array<string> = [];
  const failed: Array<string> = [];

  for (const repo of repos)
    yield* survey(repo, settings, asked?.instructions).pipe(
      Effect.tap((commit) =>
        Effect.sync(() => (commit === null ? unchanged : surveyed).push(repo)),
      ),
      Effect.catchCause((cause) =>
        RunLog.warn(`${repo}: ${reason(cause)}`).pipe(
          Effect.andThen(Effect.sync(() => failed.push(repo))),
        ),
      ),
    );

  yield* summary(
    [
      `Surveyed ${listed(surveyed)} into the wiki`,
      ...(unchanged.length === 0
        ? []
        : [`${listed(unchanged)} had nothing new`]),
      ...(failed.length === 0 ? [] : [`${listed(failed)} failed`]),
    ].join(", "),
  );

  if (failed.length > 0)
    return yield* new AgentFailed({
      message: `The survey of ${listed(failed)} failed`,
    });
});
