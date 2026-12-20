/**
 * The chat's transcript model, kept apart from the element so it can be
 * property-tested: a session's messages oldest first, the cursor to read
 * older ones, and the three ways it changes. A message with a known id
 * replaces that one in place (the runner rewrites a message as it streams), a
 * new id appends, and an older page, which the server sends newest first,
 * prepends without moving what's there. A change that leaves a message as it
 * was returns the same transcript, so the view can tell nothing happened.
 */
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";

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

  return `${message.role}.${message.text.length}.${hash(message.text)}.${parts.length}.${hash(parts)}`;
};

/** The same for its text alone, which is all its Markdown depends on. */
export const textPrint = (message: TranscriptMessage) =>
  `${message.text.length}.${hash(message.text)}`;

const same = (a: TranscriptMessage, b: TranscriptMessage) =>
  a === b ||
  (a.role === b.role &&
    a.text === b.text &&
    DateTime.toEpochMillis(a.at) === DateTime.toEpochMillis(b.at) &&
    JSON.stringify(a.parts) === JSON.stringify(b.parts));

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
 * and new ones appended. A page that doesn't reach back to anything kept
 * leaves a gap, so it replaces the lot.
 */
export const mergeLatest = (transcript: Transcript, page: Page): Transcript => {
  if (page.messages.length === 0) return transcript;

  const known = new Set(transcript.messages.map((message) => message.id));

  const reaches =
    page.next === undefined || page.messages.some((m) => known.has(m.id));

  if (!reaches || transcript.messages.length === 0) return fromPage(page);

  return page.messages.toReversed().reduce(applyMessage, transcript);
};
