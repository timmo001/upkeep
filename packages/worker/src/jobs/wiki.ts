/**
 * The wiki job: it takes the entries agents and you sent, has an agent fold
 * them into the wiki's pages in a checkout of its private repository, with
 * the repositories they name checked out beside it to check them against and
 * each entry's instructions as a head start, following the format the wiki's
 * README sets, then runs
 * that repository's checks, commits only the wiki's folder and lands it onto
 * whatever surveys pushed meanwhile. The pattern is Karpathy's
 * LLM Wiki: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f
 */
import type { Domain } from "@upkeep/api";
import { Cause, Effect, Exit, FileSystem, Path, Schema } from "effect";
import { reason } from "../Failure";
import { session as keepSession, pushed, Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import * as Wiki from "../Wiki";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords } from "./agent";
import { run } from "./bump";
import {
  type Options,
  prepare,
  pushOnce,
  sideBySide,
  work,
} from "./worktree-agent";

export type WikiSettings = NonNullable<Settings.Settings["wiki"]>;

/**
 * The agent didn't file the entries: it stopped without changing the pages,
 * left conflicts, or left pages that fail their checks. Only this fails
 * them; when git, GitHub or the server fails the run around the agent,
 * they go back in the queue for the next run.
 */
export class FilingFailed extends Schema.TaggedError<FilingFailed>()(
  "FilingFailed",
  { message: Schema.String },
) {}

/** Whether a failed filing was the agent's doing, rather than the setup's. */
export const agentsFault = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (each) => Cause.isFailReason(each) && each.error instanceof FilingFailed,
  );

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
    ...(entry.instructions == null || entry.instructions.trim() === ""
      ? []
      : [
          "Head start from whoever sent it, where to begin rather than all there is to look at:",
          "",
          ...entry.instructions
            .trim()
            .split("\n")
            .map((line) => `> ${line}`),
          "",
        ]),
    `Sent by ${entry.run === null ? (entry.session === null ? "the person" : `OpenCode session ${entry.session}`) : `Upkeep run ${entry.run}`}.`,
  ].join("\n");

/** A repository an entry names, checked out beside the notes. */
interface CodeCheckout {
  readonly repo: string;
  /** Its folder, relative to where the agent works. */
  readonly folder: string;
}

/**
 * The rule that keeps a wiki agent's session from outliving its run: its
 * folder is removed once the worker has pushed the pages, so a reply that
 * resumed it would find nothing there and wait on a permission prompt.
 */
export const sessionEnds =
  "This session ends with the run: once you end your turn, the worker commits and pushes the pages and removes this folder. So don't write in the Plannotator Inbox or ask anything, whatever other instructions say, as nobody can answer: your closing summary is shown on the run's page.";

/** What the agent is asked to do with the entries. */
export const prompt = (
  folder: string,
  entries: ReadonlyArray<Domain.WikiEntry>,
  code: ReadonlyArray<CodeCheckout> = [],
) =>
  [
    `You keep the wiki in \`${folder}/\` of the notes checkout here. Read \`${folder}/README.md\` first and follow it exactly: it sets the layout, each page's frontmatter and sections, how gaps are marked, and how \`index.md\` and \`log.md\` are kept.`,
    ...(code.length === 0
      ? []
      : [
          "",
          "The repositories the entries name are checked out beside it, at their default branch's tip, for you to read:",
          "",
          ...code.map((each) => `- ${each.repo} in \`${each.folder}\``),
          "",
          "Check each entry against the code before filing it, citing the files it rests on, and while you're in a repository's pages, fill the gaps near it that the code answers. Edit nothing in those checkouts.",
        ]),
    "",
    "File each entry below. For each one, read `index.md`, then update the pages of the sources it's about, or add one with the kind that fits it, and the page of every repository it names. A finding about a repository's own code goes in that repository's page, in the section it belongs to, or a topic page under it. Add a dated entry under Changes, record any decision under Decisions with its choices, the pick, why and its thread, keep `index.md` in step and append a line to `log.md`. Where an entry answers a `> [!TODO]` gap, write the answer in its place and remove the marker. An entry the pages already say, with nothing new, is only logged. Where an entry contradicts a page, say so on the page rather than quietly replacing it. Link every source and repository you mention with its wikilink. An entry with a head start begins where it says, then gathers the related details around it, in the code and the sources' docs, that the pages should say too.",
    "",
    "The wiki holds facts about codebases and the outside sources they use, and decisions on them. Never write how agents should work: leave that out of the wiki, and say in your summary that you left it out.",
    "",
    "Run `mise run check` in the notes checkout until it passes. Don't commit and don't push: the worker does. End with a short summary of the pages you changed, for someone reading it cold.",
    "",
    sessionEnds,
    "",
    "## Entries",
    "",
    // A run files one group at a time, or entries sent alone
    ...(entries[0]?.group == null
      ? []
      : [
          "These were sent together, from one piece of work, so file them as one: where they touch the same pages, write them as one account rather than one entry after another.",
          "",
        ]),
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

/** How many times a run rebases its pages onto others' before giving up. */
const landAttempts = 5;

/** How long the agent has to settle its pages with another run's. */
export const settleMinutes = 10;

/** A conflict marker git left in a file, at the start of a line. */
const conflictMarker = /^(<{7}|>{7})( |$)/m;

/** What the agent is told when its pages and another run's conflict. */
export const conflicted = (files: ReadonlyArray<string>, minutes: number) =>
  [
    "Another run changed the wiki while you worked, and rebasing your pages onto theirs stopped with conflicts in:",
    "",
    ...files.map((file) => `- \`${file}\``),
    "",
    `Resolve each conflict in place, keeping what both sides say: merge lists such as the frontmatter's \`repos\` and \`links\` and the index's entries, keep the later \`checked\` date, and remove every conflict marker. Don't run git: the worker finishes the rebase. Then run \`mise run check\` in the notes checkout until it passes. You have ${minutes} minutes.`,
  ].join("\n");

/** What the agent is told when the pages fail their checks after a rebase. */
export const failingAfterRebase = (failing: string, minutes: number) =>
  [
    "Your pages were rebased onto another run's changes to the wiki, and `mise run check` in the notes checkout now fails:",
    "",
    "```text",
    failing,
    "```",
    "",
    `Fix it, keeping what both runs wrote, and run \`mise run check\` until it passes. Don't run git. You have ${minutes} minutes.`,
  ].join("\n");

/**
 * Why a rebase of the wiki's pages that stopped isn't the agent's to settle:
 * nothing conflicted, so git's own error says why, or a file outside the
 * wiki's folder did. None when every conflict is one of its pages.
 */
export const rebaseStopped = (
  files: ReadonlyArray<string>,
  folder: string,
  error: string,
) =>
  files.length === 0 || files.some((file) => !file.startsWith(`${folder}/`))
    ? `Rebasing the wiki's pages stopped on ${files.length === 0 ? `something other than a conflict: ${error}` : files.join(", ")}`
    : null;

/**
 * Push a wiki run's commit, which other writers, a filing and surveys of
 * other repositories, may have beaten to the branch. It rebases onto theirs:
 * `log.md`, which only grows at its end, keeps both sides' lines, and any
 * other conflict, or checks that fail after the rebase, go back to the
 * agent in its session through `settle`. Returns the commit that landed.
 */
export const land = Effect.fnUntraced(function* <E, R>(
  repo: string,
  notes: { readonly branch: string; readonly options: Options },
  folder: string,
  /** The notes checkout's folder as the agent sees it, to name the files. */
  shown: string,
  settle: (text: string) => Effect.Effect<unknown, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Outside the checkout, so it's never committed; its patterns are read from
  // the checkout's root
  const attributes = path.join(
    path.dirname(notes.options.cwd),
    `.${path.basename(notes.options.cwd)}-attributes`,
  );

  yield* fs.writeFileString(attributes, `${folder}/log.md merge=union\n`);

  const git = (args: ReadonlyArray<string>) =>
    run(
      "git",
      ["-c", `core.attributesFile=${attributes}`, ...args],
      notes.options,
    );

  const checks = run("mise", ["run", "check"], notes.options).pipe(
    Effect.as(null),
    Effect.catch((error) =>
      Effect.succeed(error instanceof Error ? error.message : String(error)),
    ),
  );

  for (let attempt = 1; ; attempt++) {
    if (yield* pushOnce(repo, notes.branch, notes.options))
      return (yield* git(["rev-parse", "HEAD"])).trim();

    if (attempt >= landAttempts)
      return yield* new AgentFailed({
        message: `The wiki's pages didn't land after ${landAttempts} tries`,
      });

    yield* git(["fetch", "--quiet", "origin", notes.branch]);

    // What the commit left out, such as the mise.lock the checks' tools
    // rewrite, would stop the rebase as unstaged changes
    yield* git(["reset", "--quiet", "--hard", "HEAD"]);

    const rebased = yield* git(["rebase", "--quiet", "FETCH_HEAD"]).pipe(
      Effect.as(null),
      Effect.catch((error) =>
        Effect.succeed(error instanceof Error ? error.message : String(error)),
      ),
    );

    if (rebased !== null) {
      const files = (yield* git(["diff", "--name-only", "--diff-filter=U"]))
        .split("\n")
        .filter((file) => file !== "");

      // Only the wiki's own pages are the agent's to settle
      const stopped = rebaseStopped(files, folder, rebased);

      if (stopped !== null) {
        yield* git(["rebase", "--abort"]).pipe(Effect.ignore);

        return yield* new AgentFailed({ message: stopped });
      }

      yield* RunLog.info(
        `Another run changed ${files.join(", ")} meanwhile, so the agent is settling them`,
      );

      yield* settle(
        conflicted(
          files.map((file) => path.join(shown, file)),
          settleMinutes,
        ),
      );

      const left = yield* Effect.filter(files, (file) =>
        fs.readFileString(path.join(notes.options.cwd, file)).pipe(
          Effect.map((text) => conflictMarker.test(text)),
          Effect.orElseSucceed(() => false),
        ),
      );

      if (left.length > 0) {
        yield* git(["rebase", "--abort"]).pipe(Effect.ignore);

        return yield* new FilingFailed({
          message: `The agent left conflicts in ${left.join(", ")}`,
        });
      }

      yield* git(["add", "--all", "--", folder]);
      yield* git(["-c", "core.editor=true", "rebase", "--continue"]);
    }

    // What both runs wrote has to pass the notes' checks together
    const failing = yield* checks;

    if (failing !== null) {
      yield* RunLog.info(
        "The pages fail their checks after the rebase, so the agent is fixing them",
      );
      yield* settle(failingAfterRebase(failing, settleMinutes));

      const still = yield* checks;

      if (still !== null)
        return yield* new FilingFailed({
          message: `The pages still fail their checks after the rebase: ${still.split("\n")[0] ?? still}`,
        });

      // The agent's fixes go in the run's one commit
      yield* git(["add", "--all", "--", folder]);
      yield* git(["commit", "--quiet", "--no-verify", "--amend", "--no-edit"]);
    }
  }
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

/** The most repositories checked out beside the notes for one filing. */
const codeLimit = 4;

/**
 * The repositories the entries name that Upkeep tracks, the most named
 * first, for the agent to read beside the notes.
 */
const codeFor = Effect.fnUntraced(function* (
  entries: ReadonlyArray<Domain.WikiEntry>,
) {
  const tracked = new Map(
    (yield* (yield* Reporter).repos()).map((repo) => [
      repo.toLowerCase(),
      repo,
    ]),
  );

  const named = entries.flatMap((entry) => [
    ...entry.repos,
    // An entry about a repository's own code names it in `about`
    ...(/^[\w.-]+\/[\w.-]+$/.test(entry.about) ? [entry.about] : []),
  ]);

  const counts = Map.groupBy(
    named.flatMap((repo) => {
      const found = tracked.get(repo.toLowerCase());

      return found === undefined ? [] : [found];
    }),
    (repo) => repo,
  );

  return [...counts]
    .toSorted(([, a], [, b]) => b.length - a.length)
    .slice(0, codeLimit)
    .map(([repo]) => repo);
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
    const path = yield* Path.Path;
    const setup = yield* agentSettings(settings);

    // The notes and the code the entries name side by side, so the agent can
    // check an entry against the code and fill the gaps near it
    const { folder: where, trusted, checkout } = yield* sideBySide("wiki");

    return yield* Effect.gen(function* () {
      const notes = yield* checkout(settings.repo);

      const base = (yield* run(
        "git",
        ["rev-parse", "HEAD"],
        notes.options,
      )).trim();

      const code = yield* Effect.forEach(yield* codeFor(entries), (repo) =>
        checkout(repo).pipe(
          Effect.map((each) => [
            { repo, folder: path.relative(where, each.directory) },
          ]),
          Effect.catchCause((cause) =>
            RunLog.warn(
              `Couldn't check out ${repo} beside the notes: ${reason(cause)}`,
            ).pipe(Effect.as([])),
          ),
        ),
      ).pipe(Effect.map((each) => each.flat()));

      const options = { cwd: where, trusted };

      const session = yield* createSession(
        setup.opencode,
        setup.agent,
        options,
      );

      yield* RunLog.info(
        `Created OpenCode session ${session}${code.length === 0 ? "" : `, with ${code.map((each) => each.repo).join(", ")} beside the notes`}`,
      );
      yield* keepSession(session, where);

      const stopped = yield* work(
        setup.opencode,
        session,
        `Wiki: ${titled(entries)}`,
        prompt(
          path.join(path.relative(where, notes.directory), folder),
          entries,
          code,
        ),
        setup.minutes,
        options,
      );

      const said = yield* lastWords(setup.opencode, session, options).pipe(
        Effect.orElseSucceed(() => null),
      );

      // The repository's own checks, the wiki's format among them
      yield* run("mise", ["install", "--quiet"], notes.options);
      yield* run("mise", ["run", "check"], notes.options).pipe(
        Effect.mapError(
          (error) =>
            new FilingFailed({
              message: `The pages fail their checks: ${error instanceof Error ? error.message : String(error)}`,
            }),
        ),
      );

      const subject = `wiki: file ${titled(entries)}`;
      const made = yield* commitWiki(base, folder, subject, notes.options);

      // An agent that stopped, such as one that never started, and changed
      // nothing didn't file them, whatever the pages already said
      if (made === null && stopped !== null)
        return yield* new FilingFailed({
          message: stopped.split("\n")[0] ?? stopped,
        });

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
                  `Wiki: ${titled(entries)}`,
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

      return { commit, note: said ?? stopped };
    }).pipe(Effect.ensuring(Worktrees.discard(where)));
  }).pipe(Effect.exit);

  if (Exit.isFailure(filed)) {
    const note = reason(filed.cause);

    if (agentsFault(filed.cause)) {
      yield* reporter.settleWiki({ ids, state: "failed", commit: null, note });

      return yield* new AgentFailed({
        message: `Couldn't file ${titled(entries)}: ${note}`,
      });
    }

    // Git, GitHub or the server failed, not the entries: the next run
    // files them
    yield* reporter.settleWiki({ ids, state: "queued", commit: null, note });

    return yield* new AgentFailed({
      message: `Couldn't file ${titled(entries)}, so they wait for the next run: ${note}`,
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
