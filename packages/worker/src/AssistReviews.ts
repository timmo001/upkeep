/**
 * Acts on your answers to assist drafts in the Plannotator Inbox. Once a
 * minute the worker reads the Inbox message of each draft it made that's
 * waiting, and when you've answered its question, tells the server: Approve
 * has the server post it as timmo001-bot, Send feedback drafts it again with
 * your note, Drop ends it. Then it says what came of it in the thread, and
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
import { root } from "./jobs/assist";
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

/** Your answer as the server takes it, from the question's. */
export const answerOf = (
  answer: typeof Answer.Type,
): Option.Option<Api.AssistAnswer> => {
  const chosen = answer.selected?.[0];

  const note = [answer.note, answer.other]
    .flatMap((text) => (text?.trim() ? [text.trim()] : []))
    .join("\n\n");

  if (chosen === "Approve") return Option.some({ answer: "approve" });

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

    for (const draft of yield* client.work.assistDrafts()) {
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

      const answered = yield* client.work
        .assistDraftAnswer({ params: { id: draft.id }, payload: answer.value })
        .pipe(
          Effect.catchTag("AssistPostError", (error) =>
            client.work
              .assistDraft({ params: { id: error.id } })
              .pipe(Effect.map((failed) => ({ draft: failed, run: null }))),
          ),
        );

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
