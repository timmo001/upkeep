/**
 * Reports Shepherd's fixes in the Plannotator Inbox and acts on your answers
 * to held ones. Once a minute the worker that made each fix posts it: in the
 * thread its pull request was pushed from, or else in a "Shepherd: <pull
 * request>" thread of its own, as it is when that thread is on another
 * machine, which can't be written to from here. A Ship is a line, a Show a heading with what
 * it checked and its diff, and an Ask or a follow-up the same with a
 * question. Your answer, from that question or the dashboard, is acted on
 * here, where the held commit is: Approve merges it onto the branch's tip and
 * pushes it, Send back leaves it and your note to the next fix, and Drop lets
 * it go. Then it says what came of it in the same thread. Once a pull request
 * merges or closes, it's told in its thread, which is then archived.
 */
import { type Api, Client, type Domain } from "@upkeep/api";
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect";
import { run } from "./Command";
import { reason } from "./Failure";
import * as InboxTell from "./InboxTell";
import { RunLog } from "./RunLog";
import * as Settings from "./settings";
import { mergeHeld, prepare, push, worktreeId } from "./jobs/shepherd-fix";
import * as PullRequests from "./shepherd/PullRequests";
import * as Talk from "./shepherd/Talk";
import * as Worktrees from "./Worktrees";

/** How much of a diff a message shows; past it, the whole one is attached. */
const diffLines = 300;

const settingName: Record<Domain.ShepherdSetting, string> = {
  "hands-off": "Hands-off",
  light: "Light",
  standard: "Standard",
  strict: "Strict",
};

const nameOf = (pr: Domain.ShepherdPr) => `${pr.repo}#${pr.number ?? "?"}`;

const prLink = (pr: Domain.ShepherdPr) =>
  pr.number === null
    ? nameOf(pr)
    : `[${nameOf(pr)}](https://github.com/${pr.repo}/pull/${pr.number})`;

const commitLink = (pr: Domain.ShepherdPr, sha: string) =>
  `[${sha.slice(0, 7)}](https://github.com/${pr.repo}/commit/${sha})`;

/** A fix's diff as a message shows it, cut short past `diffLines`. */
export interface Diff {
  readonly text: string;
  /** Lines left out, which the attached file has. */
  readonly more: number;
}

/** A diff as a message shows it: fenced so its own fences can't end it. */
const diffBlock = (diff: Diff) =>
  [
    "````diff",
    diff.text.trimEnd(),
    "````",
    ...(diff.more > 0
      ? ["", `${diff.more} more lines are in the attached patch.`]
      : []),
  ].join("\n");

/** The agent's summary, kept to a length a message can carry. */
const summaryOf = (fix: Domain.ShepherdFix) => {
  const text = fix.summary?.trim() ?? "";

  return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
};

/** Its first line, for a Ship's one line. */
const firstLine = (fix: Domain.ShepherdFix) => {
  const line = summaryOf(fix)
    .split("\n")
    .find((each) => each.trim() !== "");

  return line === undefined
    ? ""
    : line.length > 300
      ? `${line.slice(0, 300)}…`
      : line;
};

/** The choices a held fix's question offers, by whether there's a commit to push. */
export const choicesOf = (fix: Domain.ShepherdFix) =>
  fix.outcome === "follow-up"
    ? (["Fix it here", "Leave it"] as const)
    : fix.commit === null
      ? (["Agree, change nothing", "Send back"] as const)
      : (["Approve", "Send back", "Drop"] as const);

/** What a fix's message says, with its diff when it changed anything. */
export const bodyOf = (report: Api.ShepherdReport, diff: Diff | null) => {
  const { fix, pr } = report;
  const setting = settingName[pr.setting];
  const row = fix.row === null ? "" : `"${fix.row}"`;

  const checked = [
    ...(fix.evidence === null ? [] : [`**Checked:** ${fix.evidence}`]),
    ...(fix.agent === null ? [] : [`**Agent:** \`${fix.agent}\``]),
  ].join(" · ");

  const shown = diff === null ? [] : [diffBlock(diff)];
  const agent = fix.agent === null ? "" : ` · \`${fix.agent}\``;

  switch (fix.outcome) {
    case "show":
      return [
        `### Show: ${prLink(pr)}`,
        "",
        `Pushed ${fix.commit === null ? "" : `${commitLink(pr, fix.commit)} `}as ${row}, which ${setting} pushes and shows you.`,
        "",
        summaryOf(fix),
        "",
        checked,
        "",
        ...shown,
      ].join("\n");

    case "ask":
    case "follow-up": {
      const choices = choicesOf(fix);

      const held =
        fix.outcome === "follow-up"
          ? `The agent thinks part of what came in belongs outside this pull request, so it's left for you to call.`
          : fix.commit === null
            ? `Nothing was changed: ${row} waits for you under ${setting}.`
            : `Held ${commitLink(pr, fix.commit)}, not pushed: ${row} waits for you under ${setting}.`;

      const explained =
        fix.outcome === "follow-up"
          ? "Fix it here sends it back to the next fix to do in this pull request. Leave it changes nothing; opening an issue or a pull request for it is yours to do for now."
          : fix.commit === null
            ? "Agree, change nothing posts the agent's replies on GitHub and changes nothing. Send back gives the next fix your note."
            : "Approve pushes it, merged onto anything pushed since. Send back gives the next fix your note, starting from this one. Drop lets it go.";

      return [
        `### ${fix.outcome === "ask" ? "Ask" : "Follow-up"}: ${prLink(pr)}`,
        "",
        held,
        "",
        summaryOf(fix),
        "",
        checked,
        "",
        ...shown,
        "",
        ":::question",
        fix.outcome === "follow-up"
          ? `What should happen to it on ${nameOf(pr)}?`
          : fix.commit === null
            ? `Leave ${nameOf(pr)} as the agent says?`
            : `Push this fix to ${nameOf(pr)}?`,
        "",
        explained,
        "",
        ...choices.map((choice) => `- [ ] ${choice}`),
        ":::",
      ].join("\n");
    }

    default:
      return `**Shipped** to ${prLink(pr)}${fix.commit === null ? "" : `: ${commitLink(pr, fix.commit)}`}${agent}. ${firstLine(fix)}`.trimEnd();
  }
};

const Answer = Schema.Struct({
  selected: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  other: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** Your answer to a held fix's question as the server takes it, or none. */
export const decisionOf = (
  answer: typeof Answer.Type,
): Option.Option<Api.ShepherdFixAnswer> => {
  const chosen = answer.selected?.[0];

  const note = [answer.note, answer.other]
    .flatMap((text) => (text?.trim() ? [text.trim()] : []))
    .join("\n\n");

  switch (chosen) {
    case "Approve":
    case "Agree, change nothing":
      return Option.some({ answer: "approve" });
    case "Send back":
      return Option.some({ answer: "revise", note });
    case "Fix it here":
      return Option.some({
        answer: "revise",
        note: note || "Fix it in this pull request",
      });
    case "Drop":
    case "Leave it":
      return Option.some({ answer: "drop" });
  }

  // A note of your own instead of a choice sends it back with it
  return note === "" ? Option.none() : Option.some({ answer: "revise", note });
};

/** What a held fix's thread is told once your answer was acted on. */
export const settledText = (
  report: Api.ShepherdReport,
  settle: Api.ShepherdSettle,
) => {
  const { pr } = report;

  switch (settle.settled) {
    case "pushed":
      return `Pushed${settle.commit == null ? "" : ` ${commitLink(pr, settle.commit)}`} to ${prLink(pr)}.`;
    case "agreed":
      return `Agreed: nothing changed on ${prLink(pr)}, and its replies went up on GitHub.`;
    case "revised":
      return "Sent back: the next fix takes your note, starting from this one.";
    case "dropped":
      return "Left as it is: nothing was pushed.";
    case "failed":
      return `Couldn't push it: ${settle.note ?? "no reason given"}. Nothing was pushed.`;
  }
};

/** A message to post with the Inbox's `send_message`. */
interface SendMessage {
  readonly project_path: string;
  readonly body: string;
  readonly idempotency_key: string;
  /** A new thread's name and subject, when it isn't a reply. */
  thread?: string;
  subject?: string;
  reply_to?: string;
  attachments?: ReadonlyArray<string>;
}

/** A message, and the rest of its thread, to read with `read_thread`. */
interface ReadThread {
  readonly project_path: string;
  readonly message_id: string;
  readonly format: "full";
  readonly include_resolved: boolean;
  readonly limit: number;
}

const inbox = (
  tool: "send_message" | "read_thread",
  input: SendMessage | ReadThread,
  cwd: string,
) =>
  run("plannotator", ["inbox", "call", tool, JSON.stringify(input)], {
    cwd,
    trusted: "",
  });

const Sent = Schema.fromJsonString(
  Schema.Struct({
    message_id: Schema.String,
    thread_id: Schema.String,
    questions: Schema.Array(Schema.Struct({ key: Schema.String })),
  }),
);

const Thread = Schema.fromJsonString(
  Schema.Struct({
    thread: Schema.Struct({
      messages: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          questions: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                key: Schema.String,
                state: Schema.String,
                answer: Schema.optionalKey(Schema.NullOr(Answer)),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
);

const git = (args: ReadonlyArray<string>, cwd: string) =>
  run("git", args, { cwd, trusted: "" });

/** The fix's own changes, `from..commit`, read where the repository's refs are. */
const diffOf = Effect.fnUntraced(function* (
  fix: Domain.ShepherdFix,
  directory: string,
) {
  if (fix.commit === null) return Option.none<string>();

  const from = fix.from ?? `${fix.commit}^`;

  return Option.some(
    yield* git(["diff", "--stat", "--patch", from, fix.commit], directory),
  );
});

/** Post a fix's message, and keep where it went. */
const post = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { fix, pr } = report;
  const directory = yield* Worktrees.directoryOf(pr.repo);

  const whole = yield* diffOf(fix, directory).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  // Ship is one line; what it pushed is on the pull request
  const shown =
    fix.outcome === "ship" ? Option.none<string>() : Option.map(whole, String);

  const lines = Option.map(shown, (text) => text.split("\n"));

  const diff = Option.match(lines, {
    onNone: () => null,
    onSome: (all) => ({
      text: all.slice(0, diffLines).join("\n"),
      more: Math.max(0, all.length - diffLines),
    }),
  });

  // The Inbox keeps its own copy of an attachment, so this one goes after
  const folder =
    diff !== null && diff.more > 0
      ? yield* fs.makeTempDirectory({ prefix: "upkeep-shepherd-" })
      : null;

  const patch =
    folder === null ? null : path.join(folder, `${worktreeId(pr)}.patch`);

  if (patch !== null && Option.isSome(shown))
    yield* fs.writeFileString(patch, shown.value);

  const body = bodyOf(report, diff);
  const attachments = patch === null ? {} : { attachments: [patch] };

  const send = (input: SendMessage) =>
    inbox("send_message", input, directory).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Sent)),
    );

  // In the thread it was pushed from, else Shepherd's own for it. A linked
  // machine's thread can be read from here but not written to, so one that
  // lives on another machine falls through to a thread on this one.
  const reply = Effect.fnUntraced(function* (where: string) {
    return yield* send({
      project_path: directory,
      body,
      idempotency_key: `upkeep-shepherd-${fix.run}-report`,
      reply_to: where,
      ...attachments,
    }).pipe(
      Effect.map(Option.some),
      Effect.catch((error) =>
        (error instanceof Error ? error.message : String(error)).includes(
          "thread_on_other_machine",
        )
          ? Effect.succeed(Option.none<typeof Sent.Type>())
          : Effect.fail(error),
      ),
    );
  });

  const sendReport = Effect.gen(function* () {
    for (const where of new Set([pr.thread, pr.reportThread]))
      if (where !== null) {
        const sent = yield* reply(where);

        if (Option.isSome(sent)) return { sent: sent.value, where };
      }

    const elsewhere =
      pr.thread === null
        ? ""
        : "The thread this pull request was pushed from is on another machine, which Shepherd can't write to from here, so it reports here.\n\n";

    const sent = yield* send({
      project_path: directory,
      body: `${elsewhere}${body}`,
      idempotency_key: `upkeep-shepherd-${fix.run}-report-here`,
      thread: `Shepherd: ${nameOf(pr)}`,
      subject: `Shepherd: ${nameOf(pr)}`,
      ...attachments,
    });

    return { sent, where: null };
  });

  const { sent, where } = yield* sendReport.pipe(
    Effect.ensuring(
      folder === null
        ? Effect.void
        : fs.remove(folder, { recursive: true }).pipe(Effect.ignore),
    ),
  );

  const question = sent.questions.at(-1);

  yield* client.work.shepherdReported({
    params: { id: fix.run },
    payload: {
      reported:
        question === undefined
          ? sent.message_id
          : `${sent.message_id}/${question.key}`,
      thread: where === null ? sent.thread_id : null,
    },
  });
  yield* Effect.logInfo(
    `Shepherd: reported the ${fix.outcome ?? "fix"} on ${nameOf(pr)} in the Inbox`,
  );
});

/** Your answer to a held fix's question in the Inbox, or none while it waits. */
const readAnswer = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const [message = "", key = ""] = (report.fix.reported ?? "").split("/");

  if (message === "" || key === "") return Option.none();

  const directory = yield* Worktrees.directoryOf(report.pr.repo);

  const read = yield* inbox(
    "read_thread",
    {
      project_path: directory,
      message_id: message,
      format: "full",
      include_resolved: true,
      limit: 20,
    },
    directory,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Thread)));

  const question = read.thread.messages
    .find(({ id }) => id === message)
    ?.questions?.find((asked) => asked.key === key);

  if (question?.state !== "sent" || question.answer == null)
    return Option.none();

  return decisionOf(question.answer);
});

/** Remove the ref a held fix was kept by, once it's pushed or dropped. */
const forget = (report: Api.ShepherdReport) =>
  Effect.gen(function* () {
    const { fix, pr } = report;

    if (fix.commit === null) return;

    const directory = yield* Worktrees.directoryOf(pr.repo);

    yield* git(
      [
        "update-ref",
        "-d",
        `refs/upkeep/shepherd/${worktreeId(pr)}/${fix.commit}`,
      ],
      directory,
    );
  }).pipe(Effect.ignore);

/**
 * Approve: merge the held commit onto the branch's tip in the pull
 * request's worktree and push it, then say on GitHub what the fix says. One
 * that changed nothing, such as turning a comment down, only says it.
 * Returns what came of it.
 */
const approve = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const { fix, pr, events } = report;

  const evidence: Talk.PostEvidence = (event, text) =>
    client.work.shepherdEvidence({
      params: { id: fix.run },
      payload: { event, text },
    });

  if (pr.number === null)
    return { settled: "failed", note: "it has no pull request" } as const;

  if (fix.commit === null) {
    yield* Talk.perform(pr, events, fix.talk, evidence);

    return { settled: "agreed", talked: true } as const;
  }

  const full = yield* PullRequests.read(pr.repo, pr.number);

  if (full.state !== "OPEN")
    return {
      settled: "failed",
      note: `${nameOf(pr)} ${full.state === "MERGED" ? "merged" : "closed"} first`,
    } as const;

  const { options, target } = yield* prepare(pr, full);
  const refused = yield* mergeHeld(fix.commit, options);

  if (Option.isSome(refused))
    return {
      settled: "failed",
      note: `the branch moved on and the fix no longer applies (${refused.value.split("\n")[0] ?? ""}); send it back to have it redone`,
    } as const;

  yield* push(target, options);

  const head = (yield* run("git", ["rev-parse", "HEAD"], options)).trim();

  yield* Talk.perform(pr, events, fix.talk, evidence);

  return { settled: "pushed", commit: head, talked: true } as const;
});

/** Act on your answer to a held fix, then say what came of it where it was asked. */
const act = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const { fix, pr } = report;

  const settle: Api.ShepherdSettle =
    fix.answer === "approve"
      ? yield* approve(report).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed({
              settled: "failed" as const,
              note: reason(cause),
            }),
          ),
        )
      : { settled: fix.answer === "revise" ? "revised" : "dropped" };

  if (settle.settled !== "revised" && settle.settled !== "failed")
    yield* forget(report);

  yield* client.work.shepherdSettle({
    params: { id: fix.run },
    payload: settle,
  });
  yield* Effect.logInfo(
    `Shepherd: the held fix on ${nameOf(pr)} ${settle.settled}${settle.note == null ? "" : `: ${settle.note}`}`,
  );

  const [message = ""] = (fix.reported ?? "").split("/");

  if (message === "") return;

  const directory = yield* Worktrees.directoryOf(pr.repo);

  yield* inbox(
    "send_message",
    {
      project_path: directory,
      reply_to: message,
      body: settledText(report, settle),
      idempotency_key: `upkeep-shepherd-${fix.run}-${settle.settled}`,
    },
    directory,
  );
});

/** One report: post it, pick up its answer, or act on the answer. */
const handle = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const { fix, pr } = report;

  // An answer from the dashboard can come before the question is posted
  if (fix.answer !== null) {
    // Approving waits for a fix under way on the same worktree
    if (fix.answer === "approve" && pr.state === "fixing") return;

    return yield* act(report);
  }

  if (fix.reported === null) return yield* post(report);

  const answer = yield* readAnswer(report);

  if (Option.isNone(answer)) return;

  yield* client.work.shepherdFixAnswer({
    params: { id: fix.run },
    payload: answer.value,
  });
  yield* Effect.logInfo(
    `Shepherd: you answered ${answer.value.answer} for the held fix on ${nameOf(pr)}`,
  );
});

/** How long one let go of waits for its own thread before it's told elsewhere. */
const ownThreadFor = 10 * 60 * 1000;

/** What a merged or closed pull request's message says, in a line. */
export const endedText = (ended: Api.ShepherdEnded) =>
  `${ended.merged ? "**Merged**" : "**Closed** without merging"}: [${ended.repo}#${ended.number}](https://github.com/${ended.repo}/pull/${ended.number})${ended.title === null ? "" : ` ${ended.title}`}. Shepherd has let it go.`;

/**
 * Tell one pull request Shepherd let go of in the Inbox, then archive the
 * thread: in the thread it was pushed from, or Shepherd's own, when that's
 * on this machine. Every worker tries, and the one whose thread it is takes
 * it. One no worker could tell in its own thread within 10 minutes, or with
 * none, goes in the merges thread here instead.
 */
const tellEnded = Effect.fnUntraced(function* (ended: Api.ShepherdEnded) {
  const client = yield* Client;
  const settings = yield* Settings.load();
  const project = InboxTell.projectOf(settings);

  const directory = yield* Worktrees.directoryOf(ended.repo).pipe(
    Effect.orElseSucceed(() => project),
  );

  const body = endedText(ended);

  for (const thread of [ended.thread, ended.reportThread]) {
    if (thread === null) continue;

    const told = yield* InboxTell.sendAndArchive({
      project_path: directory,
      reply_to: thread,
      body,
      idempotency_key: `upkeep-shepherd-ended-${ended.id}`,
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

    if (told) {
      yield* client.work.shepherdEndedTake({ params: { id: ended.id } });

      return yield* Effect.logInfo(
        `Shepherd: told you ${ended.repo}#${ended.number} ${ended.merged ? "merged" : "closed"}, in its thread, and archived it`,
      );
    }
  }

  const now = yield* Clock.currentTimeMillis;
  const own = ended.thread !== null || ended.reportThread !== null;

  if (own && now - ended.at < ownThreadFor) return;

  const { taken } = yield* client.work.shepherdEndedTake({
    params: { id: ended.id },
  });

  if (!taken) return;

  yield* InboxTell.sendAndArchive({
    project_path: project,
    thread: InboxTell.mergedThread,
    subject: InboxTell.mergedThread,
    body,
    idempotency_key: `upkeep-shepherd-ended-${ended.id}`,
  });
  yield* Effect.logInfo(
    `Shepherd: told you ${ended.repo}#${ended.number} ${ended.merged ? "merged" : "closed"}, in the merges thread, and archived it`,
  );
});

/** Follow this worker's Shepherd fixes in the Inbox, until it stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;

  const check = Effect.gen(function* () {
    for (const report of yield* client.work.shepherdReports())
      yield* handle(report).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't report or act on Shepherd's fix ${report.fix.run} on ${nameOf(report.pr)}: ${reason(cause)}`,
          ),
        ),
      );

    for (const ended of yield* client.work.shepherdEnded())
      yield* tellEnded(ended).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't tell you ${ended.repo}#${ended.number} ended: ${reason(cause)}`,
          ),
        ),
      );
  }).pipe(
    // Outside any run, what the checkout logs goes in the worker's own log
    Effect.provide(RunLog.worker),
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `Couldn't read Shepherd's fixes to report: ${reason(cause)}`,
      ),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("1 minute")));
});
