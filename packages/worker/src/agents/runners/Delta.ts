/**
 * Pure: a reply put together from the text events OpenCode streams while it
 * writes one (`session.text.started`, `.delta` and `.ended`, each with the
 * message's id and the part's ordinal), so a follower can show it before the
 * message is complete. A part joined midway isn't kept, since it would show
 * only its tail: its message is named instead, for the caller to read whole.
 * An ended part takes its full text over whatever the deltas made of it. A
 * message's text is its parts in ordinal order, joined by newlines as
 * `textOfParts` joins a finished one.
 */
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Option, Schema } from "effect";

/** One reply's text parts by ordinal, and whether each has ended. */
export type Parts = ReadonlyMap<
  number,
  { readonly text: string; readonly ended: boolean }
>;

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
  part: { readonly text: string; readonly ended: boolean },
): Assembly =>
  new Map(state).set(message, new Map(state.get(message)).set(ordinal, part));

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
 * wasn't seen only names its message as `missed`.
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

        return part === undefined
          ? { ...nothing, missed: assistantMessageID }
          : {
              state: put(state, assistantMessageID, ordinal, {
                text: part.text + delta,
                ended: part.ended,
              }),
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

/** Whether the assembly has every part of a message up to its last, none joined midway. */
export const whole = (state: Assembly, message: string): boolean => {
  const parts = state.get(message);

  return (
    parts !== undefined &&
    [...parts.keys()].every((ordinal) => ordinal < parts.size)
  );
};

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
