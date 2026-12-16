/**
 * The proposal job: go ahead with a proposal a source review made, once you
 * approved it or its repository takes them as they come. An agent builds it
 * in a worktree of its own, or its held patch is applied; either way it's
 * checked and pushed to the default branch. Asked for changes, an agent
 * rewrites the write-up instead, and it waits for you again.
 */
import type { Domain } from "@upkeep/api";
import { Effect, Exit, FileSystem, Schema } from "effect";
import { reason } from "../Failure";
import {
  attention,
  session as keepSession,
  pushed,
  Reporter,
  summary,
} from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { skipped } from "../Worker";
import * as Wiki from "../Wiki";
import * as Worktrees from "../Worktrees";
import { AgentFailed, createSession, lastWords } from "./agent";
import { miseTasks, run, usesMise } from "./bump";
import { noAsking, pageOf } from "./source-review";
import { type Options, prepare, push, work } from "./worktree-agent";

/** The settings a proposal's agent runs with, a source review's. */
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

/** The repository's checks: its `validate` task, or else `check`. */
const validate = Effect.fnUntraced(function* (options: Options) {
  if (!(yield* usesMise(options.cwd))) return;

  const tasks = yield* miseTasks(options);
  const task = tasks.includes("validate") ? "validate" : "check";

  if (tasks.includes(task))
    yield* run("mise", ["run", "--force", task], options);
});

/**
 * Commit whatever changed since `base` as one commit under `subject`. Null
 * when nothing changed.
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

  if ((yield* run("git", ["rev-parse", "HEAD"], options)).trim() === base)
    return null;

  yield* run("git", ["reset", "--quiet", "--soft", base], options);
  yield* run(
    "git",
    ["commit", "--quiet", "--no-verify", "-m", subject],
    options,
  );

  return (yield* run("git", ["rev-parse", "HEAD"], options)).trim();
});

const describe = (proposal: Domain.Proposal) =>
  [
    `## ${proposal.title}`,
    "",
    `Why: ${proposal.why}`,
    "",
    `How: ${proposal.how}`,
    ...(proposal.tradeOffs === null
      ? []
      : ["", `Trade-offs: ${proposal.tradeOffs}`]),
    ...(proposal.note === null
      ? []
      : ["", `The person said: ${proposal.note}`]),
  ].join("\n");

/** Mark it stale with why, so it shows for you to start again. */
const stale = Effect.fnUntraced(function* (
  proposal: Domain.Proposal,
  note: string,
) {
  yield* (yield* Reporter).updateProposal(proposal.id, {
    state: "stale",
    note,
  });
  yield* attention;

  return yield* summary(`${proposal.title} is stale: ${note}`);
});

/** Land a built or applied change: check, push and record it. */
const land = Effect.fnUntraced(function* (
  proposal: Domain.Proposal,
  prepared: Effect.Success<ReturnType<typeof prepare>>,
) {
  yield* validate(prepared.options);

  const sha = yield* push(proposal.repo, prepared.branch, prepared.options);

  yield* pushed(proposal.repo, sha, proposal.title);

  return sha;
});

/** Have an agent build an approved proposal, then check and push it. */
const build = Effect.fnUntraced(function* (id: string) {
  const reporter = yield* Reporter;
  const proposal = yield* reporter.proposal(id);

  if (proposal.state === "landed" || proposal.state === "dropped") {
    yield* RunLog.info(`${proposal.title} has already ${proposal.state}`);

    return skipped;
  }

  const setup = yield* agentSettings;

  const built = yield* Effect.gen(function* () {
    const prepared = yield* prepare(proposal.repo, "proposal", proposal.id);

    const session = yield* createSession(
      setup.opencode,
      setup.agent,
      prepared.options,
    );

    yield* reporter.updateProposal(id, { session });
    yield* keepSession(session, prepared.directory);

    yield* work(
      setup.opencode,
      session,
      `Proposal: ${proposal.title}`,
      [
        `Make this change to ${proposal.repo}, checked out here. It came from a review against an outside source, and was approved:`,
        "",
        describe(proposal),
        "",
        "Follow the repository's AGENTS.md. Keep everything it already does working as it does now. Run `mise run validate`, or `mise run check` where there's no validate task, until it passes. Don't commit and don't push: the worker does. When it turns out the change shouldn't be made after all, change nothing and say why.",
        "",
        Wiki.prompt(proposal.source === null ? [] : [pageOf(proposal.source)]),
        "",
        "End with a short summary of what you changed, for someone reading it cold.",
      ].join("\n"),
      setup.minutes,
      prepared.options,
    );

    const said = yield* lastWords(
      setup.opencode,
      session,
      prepared.options,
    ).pipe(Effect.orElseSucceed(() => null));

    yield* Wiki.record(said);

    const commit = yield* commitAll(
      prepared.base,
      proposal.title,
      prepared.options,
    );

    if (commit === null) {
      yield* Worktrees.discard(prepared.directory);

      return { sha: null, said };
    }

    const sha = yield* land(proposal, prepared);

    yield* Worktrees.discard(prepared.directory);

    return { sha, said };
  }).pipe(Effect.exit);

  if (Exit.isFailure(built)) return yield* stale(proposal, reason(built.cause));

  if (built.value.sha === null)
    return yield* stale(
      proposal,
      `The agent changed nothing: ${built.value.said ?? "it didn't say why"}`,
    );

  yield* reporter.updateProposal(id, {
    state: "landed",
    commit: built.value.sha,
  });

  return yield* summary(
    `Landed ${proposal.title} in ${proposal.repo} as ${built.value.sha.slice(0, 7)}`,
  );
});

/** Land an approved proposal's held patch: apply, check and push it. */
const apply = Effect.fnUntraced(function* (id: string) {
  const fs = yield* FileSystem.FileSystem;
  const reporter = yield* Reporter;
  const proposal = yield* reporter.proposal(id);

  if (proposal.patch === null) return yield* build(id);

  if (proposal.state === "landed" || proposal.state === "dropped") {
    yield* RunLog.info(`${proposal.title} has already ${proposal.state}`);

    return skipped;
  }

  const patch = proposal.patch;

  const landed = yield* Effect.gen(function* () {
    const prepared = yield* prepare(proposal.repo, "proposal", proposal.id);
    const file = yield* fs.makeTempFile({ prefix: "upkeep-proposal-" });

    yield* fs.writeFileString(file, patch);

    yield* run("git", ["am", "--3way", "--quiet", file], prepared.options).pipe(
      Effect.tapError(() =>
        run("git", ["am", "--abort"], prepared.options).pipe(Effect.ignore),
      ),
      Effect.ensuring(fs.remove(file).pipe(Effect.ignore)),
    );

    const sha = yield* land(proposal, prepared);

    yield* Worktrees.discard(prepared.directory);

    return sha;
  }).pipe(Effect.exit);

  if (Exit.isFailure(landed))
    return yield* stale(proposal, reason(landed.cause));

  yield* reporter.updateProposal(id, { state: "landed", commit: landed.value });

  return yield* summary(
    `Landed ${proposal.title} in ${proposal.repo} as ${landed.value.slice(0, 7)}`,
  );
});

const Rewritten = Schema.fromJsonString(
  Schema.Struct({
    title: Schema.String,
    why: Schema.String,
    how: Schema.String,
    tradeOffs: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

/** Have an agent rewrite a proposal with your comment; it waits for you again. */
const revise = Effect.fnUntraced(function* (id: string, comment: string) {
  const reporter = yield* Reporter;
  const proposal = yield* reporter.proposal(id);
  const setup = yield* agentSettings;
  const prepared = yield* prepare(proposal.repo, "proposal", proposal.id);

  const session = yield* createSession(
    setup.opencode,
    setup.agent,
    prepared.options,
  );

  yield* keepSession(session, prepared.directory);

  yield* work(
    setup.opencode,
    session,
    `Revise proposal: ${proposal.title}`,
    [
      `This proposal for ${proposal.repo}, checked out here, came from a review against an outside source. The person asked for changes to it: ${comment}`,
      "",
      describe(proposal),
      "",
      'Rewrite it as they asked, reading the repository and the source again where that helps. Don\'t change any file. End with a fenced block tagged `proposal` holding one JSON object, `{ "title", "why", "how", "tradeOffs" }`.',
      "",
      noAsking,
    ].join("\n"),
    setup.minutes,
    prepared.options,
  );

  const said = yield* lastWords(setup.opencode, session, prepared.options).pipe(
    Effect.orElseSucceed(() => null),
  );

  yield* Worktrees.discard(prepared.directory);

  const block = Wiki.fenced(said, "proposal");

  if (block === undefined)
    return yield* new AgentFailed({
      message: `The agent didn't rewrite ${proposal.title}: ${said ?? "it said nothing"}`,
    });

  const rewritten = yield* Schema.decodeUnknownEffect(Rewritten)(block);

  yield* reporter.updateProposal(id, {
    state: "waiting",
    title: rewritten.title,
    why: rewritten.why,
    how: rewritten.how,
    tradeOffs: rewritten.tradeOffs ?? null,
    note: comment,
    session,
  });
  yield* attention;

  return yield* summary(`Rewrote ${rewritten.title} for you to answer again`);
});

export const proposal = Effect.fnUntraced(function* (
  command: Domain.Command | null,
) {
  switch (command?.kind) {
    case "proposal-build":
      return yield* build(command.proposal);
    case "proposal-apply":
      return yield* apply(command.proposal);
    case "proposal-revise":
      return yield* revise(command.proposal, command.comment);
    default:
      return yield* new AgentFailed({
        message: `The proposal job needs a proposal command, not ${command?.kind ?? "none"}`,
      });
  }
});
