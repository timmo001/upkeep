/**
 * The chat's transcript model, kept apart from the element so it can be
 * property-tested: a session's messages oldest first, the cursor to read
 * older ones, and the three ways it changes. A message with a known id
 * replaces that one in place (the runner rewrites a message as it streams), a
 * new id appends, and an older page, which the server sends newest first,
 * prepends without moving what's there. A change that leaves a message as it
 * was returns the same transcript, so the view can tell nothing happened.
 */
import type {
  TranscriptMessage,
  TypedCommand,
} from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import { noteOf } from "./parts.ts";

export interface Transcript {
  /** Oldest first. */
  readonly messages: ReadonlyArray<TranscriptMessage>;
  /** The cursor that reads the page before the oldest message, when there is one. */
  readonly older: string | undefined;
}

/** A page as `sessions.transcript` answers: newest first, with `next` when older messages remain. */
export interface Page {
  readonly messages: ReadonlyArray<TranscriptMessage>;
  readonly next?: string | undefined;
}

export const empty: Transcript = { messages: [], older: undefined };

/** A command as it was typed. */
export const typedText = ({ name, text }: TypedCommand) =>
  text === "" ? `/${name}` : `/${name} ${text}`;

/** A message's words as the person reads them: a command's are what was typed. */
export const saidText = ({ command, text }: TranscriptMessage) =>
  command === undefined ? text : typedText(command);

/** A message's text as Copy and Export give it, with a line naming its skills. */
export const textWithSkills = (message: TranscriptMessage) => {
  const said = saidText(message);
  const { skills } = message;

  if (skills === undefined || skills.length === 0) return said;

  const line = `Skills: ${skills.map((skill) => `\`${skill.name}\``).join(", ")}`;

  return said === "" ? line : `${said}\n\n${line}`;
};

/** A session's messages, oldest first, as the Markdown `/export` saves. */
export const markdownOf = (
  title: string,
  name: string,
  messages: ReadonlyArray<TranscriptMessage>,
) => {
  const who = { user: "You", assistant: name, system: "System" };

  return [
    `# ${title}`,
    ...messages.flatMap((message) => {
      // A note is its one line, not all it brought with it
      const text =
        message.role === "system"
          ? (noteOf(message.id, message.text)[0]?.summary ?? "")
          : textWithSkills(message).trim();

      return text === ""
        ? []
        : [
            `## ${who[message.role]} (${DateTime.formatLocal(message.at, {
              dateStyle: "medium",
              timeStyle: "short",
              locale: "en-GB",
            })})\n\n${text}`,
          ];
    }),
    "",
  ].join("\n\n");
};

/**
 * The message a command still being sent has made, before its id is known:
 * the person's first of those that came after the ones it `had`.
 */
export const madeSince = (
  messages: ReadonlyArray<TranscriptMessage>,
  had: ReadonlySet<string>,
  sent: TypedCommand,
) => {
  let made: string | undefined;

  for (const message of messages.toReversed()) {
    if (had.has(message.id)) break;

    if (
      message.role === "user" &&
      (message.command === undefined ||
        typedText(message.command) === typedText(sent))
    )
      made = message.id;
  }

  return made;
};

const hash = (text: string) => {
  let value = 0x811c9dc5;

  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }

  return (value >>> 0).toString(36);
};

/** What a message's rendering depends on, short enough to compare and to key a cache by. */
export const fingerprint = (message: TranscriptMessage) => {
  const parts =
    message.parts === undefined ? "" : JSON.stringify(message.parts);

  return `${message.role}.${message.text.length}.${hash(message.text)}.${parts.length}.${hash(parts)}${mediaPrint(message)}`;
};

const mediaPrint = ({ media }: TranscriptMessage) =>
  media === undefined ? "" : `.${hash(JSON.stringify(media))}`;

/** The same for what it says and what became of the files it points at, which is all its Markdown depends on. */
export const textPrint = (message: TranscriptMessage) => {
  const said = saidText(message);

  return `${said.length}.${hash(said)}${mediaPrint(message)}`;
};

const same = (a: TranscriptMessage, b: TranscriptMessage) =>
  a === b ||
  (a.role === b.role &&
    a.text === b.text &&
    // Dropped once it's finished, which is where a follow can then start from
    a.unfinished === b.unfinished &&
    a.command?.name === b.command?.name &&
    a.command?.text === b.command?.text &&
    DateTime.toEpochMillis(a.at) === DateTime.toEpochMillis(b.at) &&
    JSON.stringify(a.parts) === JSON.stringify(b.parts) &&
    JSON.stringify(a.media) === JSON.stringify(b.media));

/** The message with this id replaced, a new one appended; the same transcript when nothing changed. */
export const applyMessage = (
  transcript: Transcript,
  message: TranscriptMessage,
): Transcript => {
  const index = transcript.messages.findIndex((each) => each.id === message.id);

  if (index === -1)
    return { ...transcript, messages: [...transcript.messages, message] };

  const known = transcript.messages[index];

  if (known !== undefined && same(known, message)) return transcript;

  return {
    ...transcript,
    messages: transcript.messages.with(index, message),
  };
};

/** The newest message with nothing unfinished before it, which a follow starts after. */
export const settledUpTo = (messages: ReadonlyArray<TranscriptMessage>) => {
  const unfinished = messages.findIndex((each) => each.unfinished === true);

  return messages[(unfinished === -1 ? messages.length : unfinished) - 1]?.id;
};

/** The first page read: its messages put oldest first. */
export const fromPage = (page: Page): Transcript => ({
  messages: page.messages.toReversed(),
  older: page.next,
});

/** An older page put in front, skipping what the transcript already has, with its cursor to go further back. */
export const prependPage = (transcript: Transcript, page: Page): Transcript => {
  const known = new Set(transcript.messages.map((message) => message.id));

  const fresh = page.messages.filter((message) => !known.has(message.id));

  return {
    messages: [...fresh.toReversed(), ...transcript.messages],
    older: page.next,
  };
};

/**
 * The newest page read again onto what was kept, such as when a session is
 * shown again: each message goes in oldest first, so known ones are replaced
 * and new ones appended, and those before the oldest kept go in front. A page
 * that doesn't reach back to anything kept leaves a gap, so it replaces the lot.
 */
export const mergeLatest = (transcript: Transcript, page: Page): Transcript => {
  if (page.messages.length === 0) return transcript;

  const known = new Set(transcript.messages.map((message) => message.id));

  const reaches =
    page.next === undefined || page.messages.some((m) => known.has(m.id));

  if (!reaches || transcript.messages.length === 0) return fromPage(page);

  const ordered = page.messages.toReversed();

  const start = ordered.findIndex(
    (message) => message.id === transcript.messages[0]?.id,
  );

  if (start <= 0) return ordered.reduce(applyMessage, transcript);

  return ordered.slice(start).reduce(applyMessage, {
    messages: [...ordered.slice(0, start), ...transcript.messages],
    older: page.next,
  });
};
