/**
 * Plannotator Inbox thread wire models and pure helpers for reading a thread,
 * stripping raw question/action blocks from message markdown when rendered as
 * cards, building QuestionAnswer payloads, and choosing which connected Inbox
 * pairing to try first.
 */
import type { Api } from "@upkeep/api";
import { Option, Schema } from "effect";

const InboxAuthor = Schema.Struct({
  kind: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  session: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface InboxAuthor extends Schema.Schema.Type<typeof InboxAuthor> {}

const InboxQuestionChoice = Schema.Struct({
  label: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  recommended: Schema.optionalKey(Schema.Boolean),
  settled: Schema.optionalKey(Schema.Boolean),
  pros: Schema.optionalKey(Schema.Array(Schema.String)),
  cons: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface InboxQuestionChoice extends Schema.Schema.Type<
  typeof InboxQuestionChoice
> {}

const InboxQuestionAnswer = Schema.Struct({
  v: Schema.optionalKey(Schema.Number),
  key: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
  selected: Schema.optionalKey(Schema.Array(Schema.String)),
  other: Schema.optionalKey(Schema.NullOr(Schema.String)),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  skipped: Schema.optionalKey(Schema.Boolean),
});

export interface InboxQuestionAnswer extends Schema.Schema.Type<
  typeof InboxQuestionAnswer
> {}

const InboxActionInfo = Schema.Struct({
  where: Schema.optionalKey(Schema.NullOr(Schema.String)),
  where_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  run: Schema.optionalKey(Schema.NullOr(Schema.String)),
  watching: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const InboxActionResult = Schema.Struct({
  outcome: Schema.String,
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  at: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  staged: Schema.optionalKey(Schema.Boolean),
});

export const InboxQuestion = Schema.Struct({
  key: Schema.String,
  position: Schema.optionalKey(Schema.Number),
  kind: Schema.String,
  prompt: Schema.String,
  context: Schema.optionalKey(Schema.NullOr(Schema.String)),
  choices: Schema.optionalKey(Schema.Array(InboxQuestionChoice)),
  recommendation: Schema.optionalKey(Schema.NullOr(Schema.String)),
  suggested_text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stopped: Schema.optionalKey(Schema.NullOr(Schema.String)),
  holds_up: Schema.optionalKey(Schema.Array(Schema.String)),
  state: Schema.String,
  answer: Schema.optionalKey(Schema.NullOr(InboxQuestionAnswer)),
  revision: Schema.optionalKey(Schema.Number),
  message_id: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(Schema.NullOr(InboxActionInfo)),
  action_result: Schema.optionalKey(Schema.NullOr(InboxActionResult)),
});

export interface InboxQuestion extends Schema.Schema.Type<
  typeof InboxQuestion
> {}

export const InboxMessage = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.optionalKey(Schema.String),
  reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
  author: Schema.optionalKey(Schema.NullOr(InboxAuthor)),
  subject: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.String,
  created_at: Schema.String,
  resolved_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  seq: Schema.optionalKey(Schema.Number),
  questions: Schema.optionalKey(Schema.Array(InboxQuestion)),
  attachments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  guide: Schema.optionalKey(Schema.Unknown),
});

export interface InboxMessage extends Schema.Schema.Type<typeof InboxMessage> {}

const InboxThreadRow = Schema.Struct({
  unread: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.String),
});

/**
 * How a thread is marked by the Inbox list section it's in, for the sections
 * that need the person. Sent and Quiet aren't marked: a thread whose last
 * word is an agent's sits in Quiet once nothing is asked of you.
 */
const sectionMarks = {
  stopped: { label: "Stopped on you", tone: "danger" },
  holding: { label: "Holding up work", tone: "warning" },
  waiting: { label: "Waiting on you", tone: "accent" },
  new: { label: "New", tone: "info" },
} as const satisfies Record<
  (typeof Api.inboxSectionsNeedingYou)[number],
  { readonly label: string; readonly tone: string }
>;

const isMarked = (section: string): section is keyof typeof sectionMarks =>
  Object.hasOwn(sectionMarks, section);

/** A section's mark, or undefined for Sent, Quiet and any other. */
export const inboxSectionMark = (section: string) =>
  isMarked(section) ? sectionMarks[section] : undefined;

export const InboxThreadDetail = Schema.Struct({
  thread_id: Schema.String,
  project: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        name: Schema.String,
      }),
    ),
  ),
  subject: Schema.optionalKey(Schema.NullOr(Schema.String)),
  thread_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolved_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  messages: Schema.Array(InboxMessage),
});

export interface InboxThreadDetail extends Schema.Schema.Type<
  typeof InboxThreadDetail
> {}

export const InboxThreadModel = Schema.Struct({
  row: Schema.optionalKey(Schema.NullOr(InboxThreadRow)),
  thread: InboxThreadDetail,
});

export interface InboxThreadModel extends Schema.Schema.Type<
  typeof InboxThreadModel
> {}

export const decodeThreadModel = Schema.decodeUnknownOption(InboxThreadModel);

/** Editable draft state held per open or picked question card. */
export interface QuestionDraft {
  readonly selected: ReadonlyArray<string>;
  readonly useOther: boolean;
  readonly other: string;
  readonly text: string;
  readonly note: string;
}

/** Initial draft from a question's existing saved pick, or blank. */
export const initialQuestionDraft = (
  question: InboxQuestion,
): QuestionDraft => {
  const saved = question.answer ?? null;

  if (saved === null || saved.skipped === true) {
    return {
      selected: [],
      useOther: false,
      other: "",
      text: "",
      note: "",
    };
  }

  const other = saved.other ?? "";

  return {
    selected: saved.selected ?? [],
    useOther: other.length > 0,
    other,
    text: saved.text ?? "",
    note: saved.note ?? "",
  };
};

/** Whether the draft has a non-empty answer ready to save or send. */
export const draftHasAnswer = (
  question: InboxQuestion,
  draft: QuestionDraft,
): boolean => {
  if (question.kind === "text") return draft.text.trim().length > 0;

  if (draft.useOther) return draft.other.trim().length > 0;

  return draft.selected.length > 0 || draft.other.trim().length > 0;
};

/**
 * Build the `QuestionAnswer` object Plannotator's `/picks` and `/reply`
 * endpoints expect.
 */
export const buildQuestionAnswer = (
  question: InboxQuestion,
  draft: QuestionDraft,
): Schema.JsonObject => {
  const note = draft.note.trim();

  const kind =
    question.kind === "multi" || question.kind === "text"
      ? question.kind
      : "single";

  const selected =
    question.kind === "text"
      ? []
      : question.kind === "multi"
        ? [...draft.selected]
        : draft.useOther
          ? []
          : draft.selected.slice(0, 1);

  const other = draft.other.trim();

  return {
    v: 1,
    key: question.key,
    kind,
    prompt: question.prompt.slice(0, 500),
    selected,
    ...(question.kind === "text" && { text: draft.text.trim() }),
    ...(question.kind === "multi" && other.length > 0 && { other }),
    ...(question.kind !== "text" &&
      question.kind !== "multi" &&
      draft.useOther && { other }),
    ...(note.length > 0 && { note }),
  } satisfies Schema.JsonObject;
};

const plannotatorFenceOpen =
  /^:::(question(?:-multi|-text)?|action|plan)(?:\s.*)?$/;

/**
 * Strip `:::question`, `:::action` and `:::plan` fenced blocks from a
 * message's markdown body when those blocks are already rendered as cards,
 * leaving code fences untouched.
 */
export const stripPlannotatorBlocks = (body: string): string => {
  const lines = body.split("\n");
  const kept: Array<string> = [];
  let inCodeFence = false;
  let inBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (!inBlock && /^(```|~~~)/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      kept.push(line);
      continue;
    }

    if (inCodeFence) {
      kept.push(line);
      continue;
    }

    if (!inBlock && plannotatorFenceOpen.test(trimmed)) {
      inBlock = true;
      continue;
    }

    if (inBlock) {
      if (trimmed === ":::") inBlock = false;
      continue;
    }

    kept.push(line);
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
};

/** The thread's display title, preferring the thread's name over its subject. */
export const threadTitle = (thread: InboxThreadDetail): string => {
  const name = thread.thread_name?.trim() ?? "";

  if (name.length > 0) return name;

  const subject = thread.subject?.trim() ?? "";

  if (subject.length > 0) return subject;

  return thread.thread_id;
};

/**
 * Which message ID to pass to `POST .../messages/:target/reply`: the newest
 * agent message in the thread, falling back to the last message or thread ID.
 */
export const replyTargetMessageId = (thread: InboxThreadDetail): string => {
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const message = thread.messages[index];

    if (message !== undefined && message.author?.kind === "agent")
      return message.id;
  }

  return thread.messages.at(-1)?.id ?? thread.thread_id;
};

/** Highest message sequence number in the thread, if any. */
export const latestSeq = (thread: InboxThreadDetail): Option.Option<number> => {
  let max: number | undefined;

  for (const message of thread.messages) {
    if (message.seq !== undefined && (max === undefined || message.seq > max))
      max = message.seq;
  }

  return Option.fromNullishOr(max);
};

/** Picked (drafted, unsent) questions across all messages in the thread. */
export const pickedQuestionsOf = (
  thread: InboxThreadDetail,
): ReadonlyArray<{
  readonly message_id: string;
  readonly key: string;
  readonly revision: number;
}> =>
  thread.messages.flatMap((message) =>
    (message.questions ?? [])
      .filter(
        (question) =>
          question.kind !== "action" &&
          question.state === "picked" &&
          question.answer !== null &&
          question.answer !== undefined,
      )
      .map((question) => ({
        message_id: question.message_id ?? message.id,
        key: question.key,
        revision: question.revision ?? 0,
      })),
  );

/**
 * Order connected Inbox pairings to try when opening a thread whose pairing
 * isn't fixed: exact preferred pairing, then matching machine name, then
 * online/local pairings, skipping revoked ones.
 */
export const pairingOrder = (
  pairings: ReadonlyArray<Api.InboxPairing>,
  preferredId: string,
  machine: string | null,
): ReadonlyArray<Api.InboxPairing> => {
  const usable = pairings.filter((each) => each.state !== "revoked");
  const normalizedMachine = machine?.toLowerCase() ?? null;

  const rank = (pairing: Api.InboxPairing): number => {
    if (preferredId !== "" && pairing.id === preferredId) return 0;

    if (
      normalizedMachine !== null &&
      pairing.name.toLowerCase() === normalizedMachine
    )
      return 1;

    if (pairing.state === "online" && pairing.local) return 2;

    if (pairing.state === "online") return 3;

    if (pairing.local) return 4;

    return 5;
  };

  return usable.toSorted((a, b) => rank(a) - rank(b));
};
