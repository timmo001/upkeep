/**
 * Whether a reply is shown as it is written, kept per device and off until
 * it's turned on: with it off the chat asks the server for no part-written
 * text at all, and a message arrives once, when it's complete. The Settings
 * sheet writes it and the chat reads it, through Groundwork's storage, which
 * tells each reader when it changes, here or in another tab.
 */
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";

const key = "upkeep.chat.stream";

const storage = getStorage();

export const readStreaming = (): boolean => storage.get(key) === "on";

export const writeStreaming = (on: boolean) =>
  storage.set(key, on ? "on" : "off");

/** Calls `listener` when the setting changes; returns the way to stop. */
export const watchStreaming = (listener: () => void) =>
  storage.subscribe(key, listener);
