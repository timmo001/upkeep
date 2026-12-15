/**
 * Pure helpers for the Capture sheet: parsing inbound URL query parameters and
 * PWA share-target payloads, merging incoming shared text into an existing
 * draft without overwriting it, and restoring a remembered target repository.
 */
import { shareText, type Share } from "@timmo001/groundwork-pwa";

export const maxCaptureLength = 12_000;

/** Where the chat remembers its session, so a capture can pick it before the chat mounts. */
export const chatSessionKey = "upkeep.chat.session";

/** Where the chat remembers the active session's machine across reloads. */
export const chatMachineKey = "upkeep.chat.machine";

/** The chat session and machine the chat has selected, for what launches into it; none for the default coordinator. */
export const selectedChat = () => {
  const session = localStorage.getItem(chatSessionKey) ?? "";
  const machine = localStorage.getItem(chatMachineKey) ?? "";

  return {
    ...(session !== "" && { session }),
    ...(session !== "" && machine !== "" && { machine }),
  };
};

/** Fired on `window` when a capture started a session the chat should switch to. */
export const captureLaunchedEvent = "upkeep-capture-launched";

export interface CapturePrefill {
  readonly text: string;
  readonly title: string;
  readonly repo: string;
}

export const emptyCapturePrefill: CapturePrefill = {
  text: "",
  title: "",
  repo: "",
};

const firstNonEmpty = (...values: ReadonlyArray<string | null>): string => {
  for (const value of values) {
    if (value !== null && value.trim() !== "") return value.trim();
  }

  return "";
};

/**
 * Parse `/capture` query parameters from either plain links
 * (`?title=...&text=...&url=...&repo=...`) or Groundwork's PWA share target
 * (`?share-title=...&share-text=...&share-url=...`).
 */
export const parseCaptureQuery = (search: string): CapturePrefill => {
  const params = new URLSearchParams(search);

  const title = firstNonEmpty(params.get("title"), params.get("share-title"));

  const text = firstNonEmpty(params.get("text"), params.get("share-text"));
  const url = firstNonEmpty(params.get("url"), params.get("share-url"));
  const repo = firstNonEmpty(params.get("repo"), params.get("repository"));

  const merged = shareText({
    ...(title !== "" && { title }),
    ...(text !== "" && { text }),
    ...(url !== "" && { url }),
  });

  return { text: merged, title, repo };
};

/** Convert a Groundwork PWA `Share` event payload into a capture prefill. */
export const prefillFromShare = (share: Share): CapturePrefill => ({
  text: shareText(share),
  title: share.title?.trim() ?? "",
  repo: "",
});

/**
 * Merge incoming shared or query-prefilled text into an existing draft without
 * replacing what the person has already typed. Skips appending when the draft
 * already contains the incoming text verbatim.
 */
export const appendCaptureText = (
  existing: string,
  incoming: string,
): string => {
  const cleanIncoming = incoming.trim();

  if (cleanIncoming === "") return existing;

  const cleanExisting = existing.trim();

  if (cleanExisting === "") return cleanIncoming.slice(0, maxCaptureLength);

  if (cleanExisting.includes(cleanIncoming)) return existing;

  return `${existing.trimEnd()}\n\n${cleanIncoming}`.slice(0, maxCaptureLength);
};

/**
 * Restore a previously selected repository only when it is still present in
 * the tracked repository list; otherwise fall back to Automatic (`""`).
 */
export const restoreCaptureRepo = (
  saved: string,
  repos: ReadonlyArray<string>,
): string => {
  const trimmed = saved.trim();

  return trimmed !== "" && repos.includes(trimmed) ? trimmed : "";
};
