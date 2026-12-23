/**
 * How much of a turn's work the chat shows, kept per device: Hidden leaves
 * only the "Worked for" row, Collapsed folds the thinking and tool calls
 * behind it, and Expanded opens them all. The Settings sheet writes it and
 * the chat reads it; both go through Groundwork's storage, which tells each
 * reader when it changes, here or in another tab.
 */
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { Option, Schema } from "effect";

export const displays = ["hidden", "collapsed", "expanded"] as const;

export type Display = (typeof displays)[number];

const key = "upkeep.chat.work";

const storage = getStorage();

const decode = Schema.decodeUnknownOption(Schema.Literals(displays));

export const readDisplay = (): Display =>
  Option.getOrElse(decode(storage.get(key)), () => "collapsed");

export const writeDisplay = (display: Display) => storage.set(key, display);

/** Calls `listener` when the setting changes; returns the way to stop. */
export const watchDisplay = (listener: () => void) =>
  storage.subscribe(key, listener);
