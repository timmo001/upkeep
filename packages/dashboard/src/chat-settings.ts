/**
 * The chat display settings as the page holds them: one atom the chat reads
 * through a context, seeded from the copy kept in localStorage so the first
 * paint already follows them, then kept in step with the server's. A change
 * applies at once, is saved to the server after a short pause, and reaches the
 * other tabs and devices through the server's `settings` change.
 */
import { Domain } from "@upkeep/api";
import { Atom, AsyncResult } from "effect/reactivity";
import { registry } from "./AtomController.ts";
import { saveChatSettings, serverChatSettings } from "./upkeep.ts";

const cacheKey = "upkeep:chat-settings";

/** Whether two settings hold the same values. */
export const sameSettings = (a: Domain.ChatSettings, b: Domain.ChatSettings) =>
  a.openThinking === b.openThinking &&
  a.openTools === b.openTools &&
  a.holdSeconds === b.holdSeconds &&
  a.closeMs === b.closeMs;

/** The one atom the chat reads its display settings from. */
export const chatSettings = Atom.make(
  Domain.decodeChatSettings(localStorage.getItem(cacheKey)),
);

/** How long a change waits for the next one before it's saved. */
const savePause = 400;

let pause: ReturnType<typeof setTimeout> | undefined;
let unsaved = false;

const adopt = (settings: Domain.ChatSettings) => {
  if (sameSettings(registry.get(chatSettings), settings)) return;

  registry.set(chatSettings, settings);
  localStorage.setItem(cacheKey, JSON.stringify(settings));
};

/** Change some of the settings: they apply now, and are saved a moment later. */
export const changeChatSettings = (change: Partial<Domain.ChatSettings>) => {
  adopt({ ...registry.get(chatSettings), ...change });
  unsaved = true;
  clearTimeout(pause);
  pause = setTimeout(() => {
    pause = undefined;
    registry.set(saveChatSettings, registry.get(chatSettings));
  }, savePause);
};

let started = false;

/**
 * Follow the server's copy for as long as the page lives: it replaces the
 * page's own once nothing of the page's is waiting to be saved.
 */
export const followChatSettings = () => {
  if (started) return;

  started = true;

  registry.subscribe(
    saveChatSettings,
    (result) => {
      if (AsyncResult.isWaiting(result)) return;

      unsaved = pause !== undefined;
    },
    { immediate: false },
  );

  registry.subscribe(
    serverChatSettings,
    (result) => {
      if (!AsyncResult.isSuccess(result)) return;

      if (unsaved || pause !== undefined) return;

      adopt(result.value);
    },
    { immediate: true },
  );
};
