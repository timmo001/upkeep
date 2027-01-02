/**
 * Signing this device out: the token goes, with what's kept of its scope,
 * what was written in either chat and share shortcuts, the messages kept of
 * recent chats, the copy the service worker answers notifications from and
 * the one the Android app keeps, and the page starts again unpaired.
 */
import { clearAppToken, forgetSharing } from "../android-app.ts";
import { forgetChats } from "./kept-chats.ts";
import { marksStorageKey } from "./marks.ts";
import { scopeKey, tokenKey } from "./token.ts";
import { forgetWorkerSession } from "./worker-session.ts";

/**
 * Where either chat keeps drafts, history and messages that haven't gone, and
 * Just ask the reply whose ideas were opened.
 */
const written = [
  "upkeep.chat.draft.",
  "upkeep.chat.history.",
  "upkeep.chat.skills.",
  "upkeep.chat.items.",
  "upkeep.chat.outbox",
  "upkeep.light.outbox",
  "upkeep.light.ideas",
];

const forgetWritten = () => {
  for (const key of Object.keys(localStorage))
    if (written.some((start) => key.startsWith(start)))
      localStorage.removeItem(key);
};

export const signOut = () => {
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(scopeKey);
  // The marks hold private repositories' names and logos
  localStorage.removeItem(marksStorageKey);
  forgetWritten();
  // A chat box keeps its draft again as the page goes: added after its
  // listener, this one runs after it
  window.addEventListener("pagehide", forgetWritten);
  forgetSharing();
  void Promise.all([
    clearAppToken(),
    forgetWorkerSession(),
    forgetChats(),
  ]).then(() => location.reload());
};
