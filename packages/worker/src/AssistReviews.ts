/**
 * Acts on your answers to assist drafts in the Plannotator Inbox. Once a
 * minute the worker reads the Inbox message of each draft it made that's
 * waiting, and when you've answered its question, tells the server: Approve
 * has the server post it as timmo001-bot, Send feedback drafts it again with
 * your note, Drop ends it. An approved draft whose issue or pull request
 * changed since it was drafted is asked about again in the same thread:
 * post anyway, draft it again or drop. One posted straight away, as your
 * own work's, asks Keep it or Delete it. A reply you write after a draft
 * ended is answered too, saying nothing came of it. Then it says what came of it, and
 * archives the thread once nothing is left to do there. Run folders older
 * than 14 days go, once the Inbox no longer needs their pictures.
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
import { reason } from "./Failure";
import { root, Sent } from "./jobs/assist";
import { run } from "./Command";
import * as Settings from "./settings";

/** How long a run's folder is kept, for the pictures its Inbox message shows. */
const keepMillis = 14 * 24 * 60 * 60 * 1000;

const Answer = Schema.Struct({
  selected: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  other: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/**
 * A thread as `read_thread` gives it with `format: full`: an answered
 * question is `sent`, with the choice in `selected` and any note.
 */
const Thread = Schema.fromJsonString(
  Schema.Struct({
    thread: Schema.Struct({
      messages: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          author: Schema.optionalKey(Schema.Struct({ kind: Schema.String })),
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

/**
 * Your replies in a thread after its last agent message: on a draft that has
 * ended, nothing acts on them, so they get an answer saying so.
 */
export const lateReplies = (
  messages: ReadonlyArray<{
    readonly id: string;
    readonly author?: { readonly kind: string };
  }>,
) =>
  messages
    .slice(messages.findLastIndex(({ author }) => author?.kind === "agent") + 1)
    .filter(({ author }) => author?.kind === "person");

/**
 * The ended drafts whose threads are worth checking: the newest for each
 * URL, and none whose URL has a draft still waiting, as your replies there
 * answer that one.
 */
export const latestEnded = (
  ended: ReadonlyArray<Domain.AssistDraft>,
  waiting: ReadonlyArray<Domain.AssistDraft>,
) => {
  const newest = new Map<string, Domain.AssistDraft>();

  for (const draft of ended)
    if ((newest.get(draft.url)?.at ?? -1) <= draft.at)
      newest.set(draft.url, draft);

  return [...newest.values()].filter(
    ({ url }) => !waiting.some((draft) => draft.url === url),
  );
};

/** What a reply after a draft ended is told: why nothing came of it, and what to do instead. */
const tooLate = (draft: Domain.AssistDraft) => {
  const again = `run upkeep assist ${draft.url} --ask "…" to draft a new one`;

  switch (draft.state) {
    case "posted":
      return `This draft was already posted (${draft.comment ?? draft.url}), so your reply wasn't acted on. Edit that comment on GitHub, or ${again}.`;
    case "failed":
      return `This draft couldn't be posted (${draft.note ?? "no reason given"}), so your reply wasn't acted on. To try again, ${again}.`;
    default:
      return `This draft was dropped, so your reply wasn't acted on. To try again, ${again}.`;
  }
};

/** Your answer as the server takes it, from the question's. */
export const answerOf = (
  answer: typeof Answer.Type,
): Option.Option<Api.AssistAnswer> => {
  const chosen = answer.selected?.[0];

  const note = [answer.note, answer.other]
    .flatMap((text) => (text?.trim() ? [text.trim()] : []))
    .join("\n\n");

  if (chosen === "Approve") return Option.some({ answer: "approve" });

  // Asked again once the issue or pull request changed since the draft
  if (chosen === "Post anyway")
    return Option.some({ answer: "approve", anyway: true });

  if (chosen === "Draft it again")
    return Option.some({
      answer: "revise",
      note:
        note ||
        "It changed since the last draft: write it again with what's new.",
    });

  if (chosen === "Drop") return Option.some({ answer: "drop" });

  // A note of your own instead of a choice is feedback too
  if (chosen === "Send feedback" || note !== "")
    return Option.some({ answer: "revise", note: note || "(no note)" });

  return Option.none();
};

/** What a Plannotator Inbox tool is given: plain values only. */
type InboxInput = Readonly<Record<string, string | number | boolean>>;

const inbox = (tool: string, input: InboxInput, project: string) =>
  run("plannotator", ["inbox", "call", tool, JSON.stringify(input)], {
    cwd: project,
    trusted: "",
  });

/** Your answer to a draft's question, or none while it waits. */
const readAnswer = Effect.fnUntraced(function* (
  draft: Domain.AssistDraft,
  project: string,
) {
  const [message = "", key = ""] = (draft.thread ?? "").split("/");

  if (message === "") return Option.none();

  const read = yield* inbox(
    "read_thread",
    {
      project_path: project,
      message_id: message,
      format: "full",
      include_resolved: true,
      limit: 20,
    },
    project,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Thread)));

  const question = read.thread.messages
    .find(({ id }) => id === message)
    ?.questions?.find((asked) => asked.key === key);

  if (question?.state !== "sent" || question.answer == null)
    return Option.none();

  return answerOf(question.answer);
});

/** What came of an answer, said in the draft's thread. */
const said = (answered: { draft: Domain.AssistDraft; run: string | null }) => {
  const { draft, run: redraft } = answered;

  switch (draft.state) {
    case "posted":
      return `Posted as timmo001-bot: ${draft.comment ?? draft.url}`;
    case "revised":
      return `Drafting it again with your note, as Upkeep run \`${redraft ?? ""}\`. The new draft comes here.`;
    case "dropped":
      return "Dropped: nothing was posted.";
    case "failed":
      return `Couldn't post it: ${draft.note ?? "no reason given"}.`;
    default:
      return null;
  }
};

/**
 * Ask again in the draft's thread, once you've approved it but its issue or
 * pull request changed since it was drafted, and point the draft at the new
 * question.
 */
const askAgain = Effect.fnUntraced(function* (
  draft: Domain.AssistDraft,
  changed: ReadonlyArray<string>,
  project: string,
) {
  const client = yield* Client;
  const [message = ""] = (draft.thread ?? "").split("/");

  if (message === "") return;

  const body = [
    `This wasn't posted yet: since it was drafted, ${changed.join(", and ")}. Have a look at ${draft.url} first.`,
    "",
    ":::question",
    "Post this as timmo001-bot anyway?",
    "",
    "Post anyway posts the draft above as it is. Draft it again reads the latest comments and writes it again, with your note if you add one. Drop ends it.",
    "",
    "- [ ] Post anyway",
    "- [ ] Draft it again",
    "- [ ] Drop",
    "",
    "Recommended: Draft it again",
    ":::",
  ].join("\n");

  const sent = yield* inbox(
    "send_message",
    {
      project_path: project,
      reply_to: message,
      body,
      idempotency_key: `upkeep-assist-${draft.id}-changed`,
    },
    project,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Sent)));

  const question = sent.questions.at(-1);

  if (question === undefined)
    return yield* Effect.fail("The Inbox message has no question to answer");

  yield* client.work.assistDraftThread({
    params: { id: draft.id },
    payload: { thread: `${sent.message_id}/${question.key}` },
  });
});

/**
 * Act on an ended draft's thread: for one posted straight away, your Keep it
 * or Delete it; otherwise answer your replies there, once each, saying
 * nothing came of them and what to do instead. Then archive it again.
 */
const answerLate = Effect.fnUntraced(function* (
  draft: Domain.AssistDraft,
  project: string,
) {
  const client = yield* Client;
  const [message = "", key = ""] = (draft.thread ?? "").split("/");

  if (message === "") return;

  const read = yield* inbox(
    "read_thread",
    {
      project_path: project,
      message_id: message,
      format: "full",
      include_resolved: true,
      limit: 20,
    },
    project,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Thread)));

  // A draft posted straight away asks whether to keep it, until you answer
  const asked = read.thread.messages
    .find(({ id }) => id === message)
    ?.questions?.find((question) => question.key === key);

  if (draft.state === "posted" && asked?.state === "sent") {
    const deleting = asked.answer?.selected?.[0] === "Delete it";

    const reply = deleting
      ? yield* client.work
          .assistDraftAnswer({
            params: { id: draft.id },
            payload: { answer: "delete" },
          })
          .pipe(
            Effect.as(`Deleted the comment: ${draft.comment ?? draft.url}.`),
            Effect.catchTag("AssistPostError", (error) =>
              Effect.succeed(`Couldn't delete the comment: ${error.reason}.`),
            ),
          )
      : "Kept the comment.";

    yield* Effect.logInfo(
      `You answered ${deleting ? "delete" : "keep"} to the posted assist draft for ${draft.url}`,
    );

    yield* inbox(
      "send_message",
      {
        project_path: project,
        reply_to: message,
        body: reply,
        idempotency_key: `upkeep-assist-${draft.id}-${deleting ? "deleted" : "kept"}`,
      },
      project,
    );

    yield* inbox("resolve_message", { message_id: message }, project);

    return;
  }

  const late = lateReplies(read.thread.messages).at(-1);

  if (late === undefined) return;

  yield* Effect.logInfo(
    `You replied after the assist draft for ${draft.url} ended, so saying so`,
  );

  yield* inbox(
    "send_message",
    {
      project_path: project,
      reply_to: late.id,
      body: tooLate(draft),
      idempotency_key: `upkeep-assist-${draft.id}-late-${late.id}`,
    },
    project,
  );

  yield* inbox("resolve_message", { message_id: message }, project);
});

/** Remove run folders older than 14 days. */
const sweep = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* root;
  const now = yield* Clock.currentTimeMillis;

  if (!(yield* fs.exists(folder))) return;

  for (const name of yield* fs.readDirectory(folder)) {
    const entry = path.join(folder, name);
    const info = yield* fs.stat(entry);
    const changed = Option.getOrElse(info.mtime, () => new Date(now));

    if (now - changed.getTime() > keepMillis)
      yield* fs.remove(entry, { recursive: true });
  }
});

/** Follow the Inbox for answers to this worker's drafts, until it stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;

  const check = Effect.gen(function* () {
    const settings = (yield* Settings.load()).assist;
    const project = settings?.project ?? process.cwd();

    const waiting = yield* client.work.assistDrafts();

    for (const draft of waiting) {
      const answer = yield* readAnswer(draft, project).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug(
            `Couldn't read the Inbox for assist draft ${draft.id}`,
            cause,
          ).pipe(Effect.as(Option.none())),
        ),
      );

      if (Option.isNone(answer)) continue;

      yield* Effect.logInfo(
        `You answered ${answer.value.answer} to the assist draft for ${draft.url}`,
      );

      const answered: Api.AssistAnswered = yield* client.work
        .assistDraftAnswer({ params: { id: draft.id }, payload: answer.value })
        .pipe(
          Effect.catchTag("AssistPostError", (error) =>
            client.work
              .assistDraft({ params: { id: error.id } })
              .pipe(Effect.map((failed) => ({ draft: failed, run: null }))),
          ),
        );

      if (answered.changed !== undefined && answered.changed.length > 0) {
        yield* Effect.logInfo(
          `${draft.url} changed since it was drafted, so asking again`,
        );
        yield* askAgain(draft, answered.changed, project);

        continue;
      }

      const reply = said(answered);
      const [message = ""] = (draft.thread ?? "").split("/");

      if (reply === null || message === "") continue;

      yield* inbox(
        "send_message",
        {
          project_path: project,
          reply_to: message,
          body: reply,
          idempotency_key: `upkeep-assist-${draft.id}-${answered.draft.state}`,
        },
        project,
      );

      // A redraft and a failed post still have something for you there
      if (
        answered.draft.state === "posted" ||
        answered.draft.state === "dropped"
      )
        yield* inbox("resolve_message", { message_id: message }, project);
    }

    // A reply in an ended draft's thread is answered, so it isn't lost
    const ended = yield* client.work.endedAssistDrafts();

    for (const draft of latestEnded(ended, waiting))
      yield* answerLate(draft, project).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't check the thread of the ended assist draft ${draft.id}: ${reason(cause)}`,
          ),
        ),
      );

    yield* sweep;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `Couldn't check the Inbox for answers to assist drafts: ${reason(cause)}`,
      ),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("1 minute")));
});
