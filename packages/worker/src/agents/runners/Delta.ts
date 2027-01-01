/**
 * Pure: a reply put together from the text events OpenCode streams while it
 * writes one (`session.text.started`, `.delta` and `.ended`, each with the
 * message's id and the part's ordinal), so a follower can show it before the
 * message is complete. A part joined midway would show only its tail, so its
 * message is named for the caller to read, once, and the part goes on from
 * what was read and the deltas heard since.
 * An ended part takes its full text over whatever the deltas made of it. A
 * message's text is its parts in ordinal order, joined by newlines as
 * `textOfParts` joins a finished one.
 */
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Option, Schema } from "effect";

/** One text part as put together so far. */
export interface Part {
  readonly text: string;
  readonly ended: boolean;
  /**
   * For a part joined midway: the deltas heard since, until they reach past
   * what was read. Until it's `read`, there's no `text`.
   */
  readonly heard?: string;
  readonly read?: boolean;
}

/** One reply's text parts by ordinal. */
export type Parts = ReadonlyMap<number, Part>;

/** The replies being written, by the id of the message they're in. */
export type Assembly = ReadonlyMap<string, Parts>;

export const empty: Assembly = new Map();

/** The events that carry a reply's text. */
export const textEvents = [
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
] as const;

const Started = Schema.Struct({
  assistantMessageID: Schema.String,
  ordinal: Schema.Int,
});

const Delta = Schema.Struct({
  assistantMessageID: Schema.String,
  ordinal: Schema.Int,
  delta: Schema.String,
});

const Ended = Schema.Struct({
  assistantMessageID: Schema.String,
  ordinal: Schema.Int,
  text: Schema.String,
});

const decodeStarted = Schema.decodeUnknownOption(Started);
const decodeDelta = Schema.decodeUnknownOption(Delta);
const decodeEnded = Schema.decodeUnknownOption(Ended);

const put = (
  state: Assembly,
  message: string,
  ordinal: number,
  part: Part,
): Assembly =>
  new Map(state).set(message, new Map(state.get(message)).set(ordinal, part));

/**
 * A part as read, with the deltas heard since joining it. They begin somewhere
 * in what was read, or just past it: taken as the place where the read holds
 * the longest run of them, the latest of two as long. Once they reach past the
 * read, the part goes on as any other.
 */
const place = (text: string, heard: string): Part => {
  let held = 0;
  let end = text.length;

  for (let at = text.length - 1; at >= 0; at--) {
    if (text[at] !== heard[0]) continue;

    const size = Math.min(heard.length, text.length - at);

    if (size > held && text.startsWith(heard.slice(0, size), at)) {
      held = size;
      end = at + size;
    }
  }

  return end === text.length && heard.length > held
    ? { text: text + heard.slice(held), ended: false }
    : { text, ended: false, heard, read: true };
};

/** A part not yet read, holding what's heard of it. */
const unread = (heard: string): Part => ({
  text: "",
  ended: false,
  heard,
  read: false,
});

/** The assembly after an event, and the message it changed, when it changed one. */
export interface Applied {
  readonly state: Assembly;
  readonly message: string | undefined;
  /** A message with text for a part whose start wasn't seen, so the assembly lacks it. */
  readonly missed?: string;
}

/**
 * The assembly after one event, and the message it changed, when it changed
 * one. Events of other kinds change nothing, and text for a part whose start
 * wasn't seen is only kept for when it's read, naming its message as `missed`.
 */
export const apply = (state: Assembly, event: Wire.Event): Applied => {
  const nothing: Applied = { state, message: undefined };

  if (event.type === "session.text.started")
    return Option.match(decodeStarted(event.data), {
      onNone: () => nothing,
      onSome: ({ assistantMessageID, ordinal }) => ({
        state: put(state, assistantMessageID, ordinal, {
          text: "",
          ended: false,
        }),
        message: assistantMessageID,
      }),
    });

  if (event.type === "session.text.delta")
    return Option.match(decodeDelta(event.data), {
      onNone: () => nothing,
      onSome: ({ assistantMessageID, ordinal, delta }) => {
        const part = state.get(assistantMessageID)?.get(ordinal);

        if (part === undefined || part.read === false)
          return {
            state: put(
              state,
              assistantMessageID,
              ordinal,
              unread((part?.heard ?? "") + delta),
            ),
            message: undefined,
            missed: assistantMessageID,
          };

        return {
          state: put(
            state,
            assistantMessageID,
            ordinal,
            part.heard === undefined
              ? { text: part.text + delta, ended: part.ended }
              : place(part.text, part.heard + delta),
          ),
          message: assistantMessageID,
        };
      },
    });

  if (event.type === "session.text.ended")
    return Option.match(decodeEnded(event.data), {
      onNone: () => nothing,
      onSome: ({ assistantMessageID, ordinal, text }) =>
        state.get(assistantMessageID)?.has(ordinal) === true
          ? {
              state: put(state, assistantMessageID, ordinal, {
                text,
                ended: true,
              }),
              message: assistantMessageID,
            }
          : { ...nothing, missed: assistantMessageID },
    });

  return nothing;
};

/** Whether the assembly has every part of a message up to its last, none joined midway and unread. */
export const whole = (state: Assembly, message: string): boolean => {
  const parts = state.get(message);

  return (
    parts !== undefined &&
    [...parts].every(
      ([ordinal, part]) => ordinal < parts.size && part.read !== false,
    )
  );
};

/** A message's text parts as read, each taken with what's been heard of it. A part seen from its start stays. */
export const seed = (
  state: Assembly,
  message: string,
  texts: ReadonlyArray<string>,
): Assembly =>
  texts.reduce((next, text, ordinal) => {
    const part = next.get(message)?.get(ordinal);

    return part !== undefined && part.heard === undefined
      ? next
      : put(next, message, ordinal, place(text, part?.heard ?? ""));
  }, state);

/** Words may have been lost: every part still open is to be read again. */
export const lapse = (state: Assembly): Assembly =>
  new Map(
    [...state].map(([message, parts]) => [
      message,
      new Map(
        [...parts].map(([ordinal, part]) => [
          ordinal,
          part.ended ? part : unread(""),
        ]),
      ),
    ]),
  );

/** What a message says so far: its parts in ordinal order, joined by newlines. */
export const textOf = (state: Assembly, message: string): string =>
  [...(state.get(message) ?? [])]
    .toSorted(([a], [b]) => a - b)
    .map(([, part]) => part.text)
    .join("\n");

/** Forgets a message, once its complete form has been sent. */
export const forget = (state: Assembly, message: string): Assembly => {
  const next = new Map(state);

  next.delete(message);

  return next;
};
