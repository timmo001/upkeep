/**
 * Offers each proposal a source review made where you answer it, in the
 * Plannotator Inbox, and acts on your answer, so the review's agent never
 * asks or starts anything itself. Once a minute a worker that runs source
 * reviews takes each waiting proposal no other worker asks about, and asks
 * in its repository's proposals thread: start it in Upkeep, start it
 * locally, not now or drop, or a note of your own to have it rewritten.
 * Your answer goes to the server, which takes it as the dashboard's: Start
 * in Upkeep queues the `proposal` job, as the server queues a heal, and the
 * rest are kept and filed in the wiki's decisions. Then what came of it is
 * said in the thread, also for an answer given on the dashboard meanwhile,
 * and a rewritten one is asked again there.
 */
import { type Api, Client, type Domain } from "@upkeep/api";
import { Clock, Effect, Option, Schedule } from "effect";
import { reason } from "./Failure";
import * as InboxTell from "./InboxTell";
import * as Notify from "./Notify";
import { RunLog } from "./RunLog";
import * as Settings from "./settings";
import * as Worktrees from "./Worktrees";

/** The choices a proposal's question offers, in order. */
export const choices = [
  "Start in Upkeep",
  "Start locally",
  "Not now",
  "Drop",
] as const;

/** The repository's name without its owner. */
const short = (repo: string) => repo.split("/").at(-1) ?? repo;

/** The thread a repository's proposals are asked in. */
export const threadOf = (repo: string) => `Upkeep: ${short(repo)} proposals`;

/** What a proposal's message says, with its question. */
export const questionBody = (
  proposal: Domain.Proposal,
  page: string | null,
) => {
  const how = proposal.patch === null ? "builds it" : "lands its held patch";

  return [
    `### ${proposal.title}`,
    "",
    `Proposed for ${proposal.repo}${proposal.source === null ? "" : ` by the review against ${proposal.source}`}.`,
    "",
    `**Why:** ${proposal.why}`,
    "",
    `**How:** ${proposal.how}`,
    ...(proposal.tradeOffs === null
      ? []
      : ["", `**Trade-offs:** ${proposal.tradeOffs}`]),
    ...(page === null ? [] : ["", `[Open it in Upkeep](${page})`]),
    "",
    ":::question",
    `Start "${proposal.title}" in ${short(proposal.repo)}?`,
    "",
    `Upkeep's source review proposed this change to ${proposal.repo}. Start in Upkeep ${how} in a checkout of its own on any worker, checks it and pushes it. Start locally keeps it approved for you to build yourself, and nothing runs. A note without a choice has it rewritten with your note and asked again here.`,
    "",
    ...choices.map((choice) => `- [ ] ${choice}`),
    "",
    `Recommended: ${proposal.mode === "write-up" ? "Start locally" : "Start in Upkeep"}`,
    ":::",
  ].join("\n");
};

/** Your answer to a proposal's question as the server takes it, or none. */
export const answerOf = (
  answer: InboxTell.Answer,
): Option.Option<Api.ProposalAnswer> => {
  const note = InboxTell.noteOf(answer);
  const why = note === "" ? null : note;

  switch (answer.selected?.[0]) {
    case "Start in Upkeep":
      return Option.some({ answer: "approve", note: why });
    case "Start locally":
      return Option.some({ answer: "local", note: why });
    case "Not now":
      return Option.some({ answer: "later", note: why });
    case "Drop":
      return Option.some({ answer: "drop", note: why });
  }

  // A note of your own instead of a choice asks for a rewrite
  return note === "" ? Option.none() : Option.some({ answer: "revise", note });
};

/**
 * What a proposal's thread is told once your answer was taken, by where it
 * stands now, or none while it's still waiting on you.
 */
export const outcomeText = (
  proposal: Domain.Proposal,
  revising: boolean,
): string | null => {
  const commit =
    proposal.commit === null
      ? ""
      : ` as [${proposal.commit.slice(0, 7)}](https://github.com/${proposal.repo}/commit/${proposal.commit})`;

  switch (proposal.state) {
    case "waiting":
      return revising
        ? "Rewriting it with your note. The new write-up is asked here once it's ready."
        : null;
    case "building":
      return `Started in Upkeep: an agent builds it in a checkout of its own, then it's checked and pushed to ${proposal.repo}.`;
    case "applying":
      return `Started in Upkeep: its held patch is applied, checked and pushed to ${proposal.repo}.`;
    case "landed":
      return `Landed in ${proposal.repo}${commit}.`;
    case "approved":
      return "Kept for you to start locally: nothing runs in Upkeep. The write-up above is what to build.";
    case "later":
      return `Put off${proposal.until === null ? "" : ` until ${new Date(proposal.until).toISOString().slice(0, 10)}`}: it's asked again then, or sooner if its source changes again.`;
    case "dropped":
      return "Dropped: a later review proposing it leaves it dropped.";
    case "stale":
      return `Stale: ${proposal.note ?? "it no longer applies"}.`;
  }
};

/** Where a repository's proposals are filed in the Inbox. */
const projectOf = (repo: string) =>
  Worktrees.directoryOf(repo).pipe(
    Effect.catchCause(() =>
      Settings.load().pipe(
        Effect.map(InboxTell.projectOf),
        Effect.orElseSucceed(() => process.cwd()),
      ),
    ),
  );

/** Ask about one waiting proposal in its repository's thread. */
const ask = Effect.fnUntraced(function* (proposal: Domain.Proposal) {
  const client = yield* Client;

  const { taken } = yield* client.work.proposalTake({
    params: { proposal: proposal.id },
  });

  if (!taken) return;

  const project = yield* projectOf(proposal.repo);

  const page = yield* Notify.dashboardPage("proposals").pipe(
    Effect.orElseSucceed(() => null),
  );

  const body = questionBody(proposal, page);
  // Each ask is a new question: one asked again, after a rewrite or one that
  // failed, must never get back the earlier question with its old answer
  const key = `upkeep-proposal-${proposal.id}-${yield* Clock.currentTimeMillis}`;

  // The repository's open proposals thread, by its name, or a new one
  const sent = yield* InboxTell.send({
    project_path: project,
    body,
    idempotency_key: key,
    thread: threadOf(proposal.repo),
    subject: threadOf(proposal.repo),
  });

  const question = sent.questions?.at(-1);

  if (question === undefined)
    return yield* Effect.fail("The Inbox message has no question to answer");

  yield* client.work.proposalAsked({
    params: { proposal: proposal.id },
    payload: {
      asked: `${sent.message_id}/${question.key}`,
      thread: sent.thread_id,
    },
  });
  yield* Effect.logInfo(
    `Asked you in the Inbox about the proposal ${proposal.title} for ${proposal.repo}`,
  );
});

/**
 * Act on one asked proposal: take your answer, or say what came of one given
 * elsewhere, then let it go, archiving the thread when none of its other
 * proposals waits there.
 */
const settle = Effect.fnUntraced(function* (
  proposal: Domain.Proposal,
  asked: string,
  others: ReadonlyArray<Domain.Proposal>,
) {
  const client = yield* Client;
  const project = yield* projectOf(proposal.repo);
  const [message = ""] = asked.split("/");

  // Answered on the dashboard meanwhile, its question no longer applies
  const elsewhere = proposal.state !== "waiting";

  const given = elsewhere
    ? Option.none<Api.ProposalAnswer>()
    : Option.flatMap(yield* InboxTell.answerTo(asked, project), answerOf);

  if (!elsewhere && Option.isNone(given)) return;

  const taken = Option.isSome(given)
    ? yield* client.work.proposalAnswer({
        params: { proposal: proposal.id },
        payload: given.value,
      })
    : { taken: false, proposal };

  const now = taken.proposal;
  const revising = Option.isSome(given) && given.value.answer === "revise";
  const text = outcomeText(now, revising);
  // Answered elsewhere first, its question no longer waits on you
  const late = elsewhere || !taken.taken;

  if (text !== null)
    yield* InboxTell.send({
      project_path: project,
      body: late ? `Answered on the dashboard. ${text}` : text,
      idempotency_key: `upkeep-proposal-${proposal.id}-${message}-${now.state}`,
      reply_to: message,
      supersedes: late ? [asked] : [],
    });

  yield* client.work.proposalAsked({
    params: { proposal: proposal.id },
    payload: { asked: null, thread: null },
  });

  if (Option.isSome(given))
    yield* Effect.logInfo(
      `You answered ${given.value.answer} to the proposal ${proposal.title} for ${proposal.repo}`,
    );

  const waitingThere = others.some(
    (other) =>
      other.id !== proposal.id &&
      other.thread === proposal.thread &&
      (other.asked !== null || other.state === "waiting"),
  );

  if (!revising && !waitingThere && proposal.thread !== null)
    yield* InboxTell.archive(proposal.thread, project).pipe(Effect.ignore);
});

/** Follow the Inbox for the proposals this worker asks about, until it stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;

  const check = Effect.gen(function* () {
    const asking = yield* client.work.proposalsAsking();

    for (const proposal of asking)
      yield* (
        proposal.asked === null
          ? ask(proposal)
          : settle(proposal, proposal.asked, asking)
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't ask about or act on the proposal ${proposal.title} for ${proposal.repo}: ${reason(cause)}`,
          ),
        ),
      );
  }).pipe(
    // Outside any run, what the checkout logs goes in the worker's own log
    Effect.provide(RunLog.worker),
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `Couldn't check the Inbox for answers to proposals: ${reason(cause)}`,
      ),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("1 minute")));
});
