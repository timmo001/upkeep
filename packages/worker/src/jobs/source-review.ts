/**
 * The source-review job: an agent reads a repository's changed sources
 * against it, with what each source says to look for. It sends what it
 * learned to the wiki, keeps the repository's source list in `tooling.yml`
 * current, which lands on its own unless the repository holds everything,
 * and proposes what the repository should change, which waits for you as
 * its `proposals:` mode says.
 */
import { type Api, Catalogue, type Domain } from "@upkeep/api";
import { Effect, FileSystem, Path, Schema } from "effect";
import { reason } from "../Failure";
import {
  session as keepSession,
  listed,
  pushed,
  Reporter,
  summary,
  trackedRepos,
} from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { skipped } from "../Worker";
import * as Wiki from "../Wiki";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords } from "./agent";
import { run } from "./bump";
import { decode, type Source, toolingFile } from "./drift";
import { prepare, push, work } from "./worktree-agent";

/** A change the agent says the repository should make, for you to decide. */
export const Proposal = Schema.Struct({
  title: Schema.String,
  /** What changed in the source and why it matters to the repository. */
  why: Schema.String,
  /** How it would be done. */
  how: Schema.String,
  tradeOffs: Schema.optionalKey(Schema.String),
  /** The source it came from. */
  source: Schema.optionalKey(Schema.String),
});

export interface Proposal extends Schema.Schema.Type<typeof Proposal> {}

/** The page a source's wiki entries go to, such as `sources/wcag-2-2`. */
export const pageOf = (name: string) =>
  `sources/${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}`;

/** What changed in one source, from its links' states. */
const changeOf = (states: ReadonlyArray<Domain.SourceState>) => {
  if (states.some((state) => state.full))
    return "This is the monthly full review: review the repository against everything the source says now, not only what changed.";

  if (states.every((state) => state.previous === null))
    return "The repository started following it, so this is its first review against it.";

  return states
    .flatMap((state) =>
      state.previous === null
        ? []
        : [
            /^[0-9a-f]{16}$/.test(state.seen ?? "")
              ? `${state.link} changed since ${state.reviewedAt === null ? "it was first seen" : new Date(state.reviewedAt).toISOString().slice(0, 10)}.`
              : `${state.link} moved from ${state.previous} to ${state.seen}.`,
          ],
    )
    .join(" ");
};

const describe = (source: Source, states: ReadonlyArray<Domain.SourceState>) =>
  [
    `### ${source.name}`,
    "",
    `Links: ${source.links.join(", ")}`,
    ...(source.section === undefined
      ? []
      : [`Watched section: ${source.section}`]),
    `What changed: ${changeOf(states)}`,
    "Look for:",
    ...source.look.map((line) => `- ${line}`),
    `Its wiki page: \`wiki/${pageOf(source.name)}.md\``,
  ].join("\n");

const prompt = (
  repo: string,
  described: ReadonlyArray<string>,
  pages: ReadonlyArray<string>,
) =>
  [
    `You're reviewing ${repo}, checked out here, against outside sources it follows in its \`${toolingFile}\`. Each changed, or is due its review:`,
    "",
    described.join("\n\n"),
    "",
    "For each source: read it at its links, focusing on what changed, and compare it with the repository using what it says to look for. Read what the wiki already says about it first.",
    "",
    Wiki.prompt(pages),
    "",
    `Keep the repository's source list current: you may edit \`${toolingFile}\` to fix a link that moved, follow a related source worth following, or make a \`look\` line sharper. Don't edit any other file: a change the repository itself should make is a proposal.`,
    "",
    'End with a fenced block tagged `proposals` holding a JSON array of what the repository should change, each `{ "title": <short>, "why": <what changed in the source and why it matters here>, "how": <how it would be done>, "tradeOffs": <what it costs or locks, if anything>, "source": <the source\'s name> }`. A change that isn\'t worth making now still goes in when it\'s worth recording, saying why in `why`. Use `[]` when nothing should change.',
    "",
    "Don't commit and don't push: the worker does. End with a short summary for someone reading it cold, before the blocks.",
    "",
    noAsking,
  ].join("\n");

/**
 * Why the agent leaves the asking to Upkeep: its session ends with the run,
 * and a reply to a question of its own wakes nobody who can act on it.
 */
export const noAsking =
  "This session ends with the run, and nobody can answer you in it. So whatever other instructions say, don't write in the Plannotator Inbox, don't ask anything, don't open issues or pull requests, and don't start any work yourself, such as an Upkeep job: what the repository should change goes in the block you end with, and Upkeep asks the person about each proposal, offering to start it in Upkeep or locally.";

/** The settings a source review's agent runs with. */
const agentSettings = Effect.gen(function* () {
  const settings = yield* Settings.load();
  const agent = settings.sources?.agent ?? settings.heal?.agents?.[0];

  if (agent === undefined)
    return yield* new AgentFailed({
      message:
        "This worker has no sources.agent or heal.agents in its settings",
    });

  return {
    agent,
    opencode: settings.heal?.opencode ?? "opencode2",
    minutes: settings.sources?.sessionMinutes ?? 30,
  };
});

/** The proposals in the agent's `proposals` block, or none when it's missing or wrong. */
export const proposalsIn = Effect.fnUntraced(function* (said: string | null) {
  const block = Wiki.fenced(said, "proposals");

  if (block === undefined) return [];

  return yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Array(Proposal)),
  )(block).pipe(
    Effect.catch((cause) =>
      RunLog.warn(
        `Skipped the agent's proposals, which weren't a list of proposals: ${String(cause)}`,
      ).pipe(Effect.as([])),
    ),
  );
});

/** Review one repository against its pending sources. */
export const reviewRepository = Effect.fnUntraced(function* (repo: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const reporter = yield* Reporter;

  const pending = (yield* reporter.sourceStates([repo])).filter(
    (state) => state.pending,
  );

  if (pending.length === 0) return "current" as const;

  const setup = yield* agentSettings;

  const prepared = yield* prepare(repo, "source", `${Date.now().toString(36)}`);

  const file = path.join(prepared.directory, toolingFile);

  const { sources, proposals: mode } = yield* decode(
    yield* fs.readFileString(file),
  );

  const names = new Set(pending.map((state) => state.source));
  const due = sources.filter((source) => names.has(source.name));

  if (due.length === 0) {
    yield* reporter.settleSourceReview(repo, [...names]);
    yield* Worktrees.discard(prepared.directory);

    return "current" as const;
  }

  const described = due.map((source) =>
    describe(
      source,
      pending.filter((state) => state.source === source.name),
    ),
  );

  const session = yield* createSession(
    setup.opencode,
    setup.agent,
    prepared.options,
  );

  yield* RunLog.info(
    `${repo}: reviewing ${due.map((source) => source.name).join(", ")} in OpenCode session ${session}`,
  );
  yield* keepSession(session, prepared.directory);

  yield* work(
    setup.opencode,
    session,
    `Sources: ${repo}`,
    prompt(repo, described, [
      ...due.map((source) => pageOf(source.name)),
      `repos/${repo}`,
    ]),
    setup.minutes,
    prepared.options,
  );

  const said = yield* lastWords(setup.opencode, session, prepared.options).pipe(
    Effect.orElseSucceed(() => null),
  );

  yield* Wiki.record(said);

  const changed = (yield* run(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    prepared.options,
  ))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.slice(3));

  // Only the source list lands on its own, and only when it still decodes
  const ownList =
    changed.length > 0 &&
    changed.every((changedFile) => changedFile === toolingFile);

  const listDecodes = ownList
    ? yield* decode(yield* fs.readFileString(file)).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          RunLog.warn(
            `${repo}: the agent's ${toolingFile} doesn't decode, so it's left out: ${String(cause)}`,
          ).pipe(Effect.as(false)),
        ),
      )
    : false;

  if (!ownList && changed.length > 0)
    yield* RunLog.warn(
      `${repo}: left out the agent's changes to ${changed.join(", ")}: only ${toolingFile} lands on its own`,
    );

  const held: Array<Api.ProposalInput> = [];

  if (ownList && listDecodes) {
    const subject = `Update the sources ${repo.split("/").at(-1) ?? repo} follows`;

    yield* run("git", ["add", "--", toolingFile], prepared.options);
    yield* run(
      "git",
      ["commit", "--quiet", "--no-verify", "-m", subject],
      prepared.options,
    );

    // A repository that holds everything holds its source list's updates too
    if (mode === "always-held") {
      const patch = yield* run(
        "git",
        ["format-patch", "--stdout", `${prepared.base}..HEAD`],
        prepared.options,
      );

      held.push({
        title: subject,
        why: `The review of ${due.map((source) => source.name).join(", ")} changed the sources ${repo} follows, or what it looks for in them.`,
        how: `Apply the held patch to ${toolingFile}.`,
        patch,
        base: prepared.base,
      });
    } else {
      const sha = yield* push(repo, prepared.branch, prepared.options);

      yield* pushed(repo, sha, subject);
      yield* RunLog.info(`${repo}: pushed ${sha.slice(0, 7)}, ${subject}`);
    }
  }

  const proposals = [
    ...held,
    ...(yield* proposalsIn(said)).map((proposal): Api.ProposalInput => ({
      title: proposal.title,
      why: proposal.why,
      how: proposal.how,
      tradeOffs: proposal.tradeOffs ?? null,
      source: proposal.source ?? null,
    })),
  ];

  if (proposals.length > 0) {
    const kept = yield* reporter.putProposals(repo, mode, proposals);

    yield* RunLog.info(
      `${repo}: proposed ${kept.map((each) => each.title).join("; ")}${kept.length < proposals.length ? `, leaving out ${proposals.length - kept.length} dropped before` : ""}`,
    );
  }

  yield* reporter.settleSourceReview(repo, [...names]);
  yield* Worktrees.discard(prepared.directory);

  return proposals.length === 0 ? ("reviewed" as const) : ("proposed" as const);
});

/** Review each repository in the run's scope that has a pending source. */
export const sourceReview = Effect.fnUntraced(function* () {
  const repos = yield* trackedRepos(Catalogue.sources.id);
  const reviewed: Array<string> = [];
  const proposed: Array<string> = [];
  const failed: Array<string> = [];

  for (const repo of repos)
    yield* reviewRepository(repo).pipe(
      Effect.tap((outcome) =>
        Effect.sync(() => {
          if (outcome === "reviewed") reviewed.push(repo);

          if (outcome === "proposed") proposed.push(repo);
        }),
      ),
      Effect.catchCause((cause) =>
        RunLog.warn(`${repo}: ${reason(cause)}`).pipe(
          Effect.andThen(Effect.sync(() => failed.push(repo))),
        ),
      ),
    );

  if (reviewed.length + proposed.length + failed.length === 0) return skipped;

  yield* summary(
    [
      `Reviewed ${listed([...reviewed, ...proposed])}`,
      ...(proposed.length === 0
        ? []
        : [`with proposals for ${listed(proposed)}`]),
      ...(failed.length === 0 ? [] : [`${listed(failed)} failed`]),
    ].join(", "),
  );

  if (failed.length > 0)
    return yield* new AgentFailed({
      message: `The review of ${listed(failed)} failed`,
    });
});
