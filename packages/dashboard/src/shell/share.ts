/**
 * Shares from other apps: the Android app's Share menu, through its shell, and
 * the installed web app's share target. One can arrive before the page that
 * takes it is drawn, so they're held here until `takePendingShares` asks.
 */
import type { SharedFile } from "@timmo001/groundwork-mobile/bridge";
import type { ShellShare } from "@timmo001/groundwork-mobile/view";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import {
  admit,
  mimeOf,
  type Refusal,
  refusalLines,
} from "../chat/attachments.ts";
import { inOrder, type Home } from "./order.ts";

type Take = (share: ShellShare) => void;

const held: Array<ShellShare> = [];

// The shell hands a share to `connectMobile`'s `onShare`, then dispatches the
// same object as `gw-share`, which `connectPwa`'s `onShare` hears too
const offered = new WeakSet<ShellShare>();

let taker: Take | undefined;

export const offerShare = (share: ShellShare) => {
  if (offered.has(share)) return;

  offered.add(share);

  if (taker === undefined) held.push(share);
  else taker(share);
};

/** Gives `take` every share held, then each new one as it arrives, until the returned call. */
export const takePendingShares = (take: Take) => {
  taker = take;

  for (const share of held.splice(0)) take(share);

  return () => {
    if (taker === take) taker = undefined;
  };
};

/** Gives a taken share back, for whoever takes shares next, and stops taking. */
export const passOn = (share: ShellShare) => {
  taker = undefined;
  held.push(share);
};

/**
 * The coordinators a share or an ask can go to: the active ones, in the order
 * they're listed everywhere.
 */
export const shareCoordinators = (
  coordinators: Iterable<Coordinator>,
  home: Home,
) =>
  inOrder(
    [...coordinators].filter((coordinator) => coordinator.state === "active"),
    home,
  );

/** The id of the launcher's sharing shortcut for a coordinator, which a share sent to it carries back. */
export const shareShortcutId = (coordinator: Pick<Coordinator, "id">) =>
  `share:${coordinator.id}`;

type Check = (bytes: number) => Refusal | undefined;

/** A shared file's content, or why it can't be attached. */
const readWithin = async (
  file: SharedFile,
  refusal: Check,
): Promise<Blob | Refusal> => {
  const controller = new AbortController();
  const response = await fetch(file.url, { signal: controller.signal });

  if (!response.ok) throw new Error(`${response.status}`);

  // The sharing app can give a size that isn't the file's
  if (file.size !== undefined) {
    const blob = await response.blob();

    return refusal(blob.size) ?? blob;
  }

  // No size given: count it as it arrives, and stop at the limit
  const reader = response.body?.getReader();
  const chunks: Array<Uint8Array<ArrayBuffer>> = [];
  let over = refusal(Number(response.headers.get("content-length") ?? 0) || 0);
  let seen = 0;

  while (over === undefined && reader !== undefined) {
    const { done, value } = await reader.read();

    if (done) break;

    seen += value.byteLength;
    over = refusal(seen);
    chunks.push(value);
  }

  if (over === undefined) return new Blob(chunks);

  controller.abort();

  return over;
};

/**
 * Reads the files of a share that fit in a box already holding `held`, one at
 * a time, and says why for the rest. One known to be over a cap is never
 * fetched, and `release` is called with them all, whichever way each went.
 */
export const readSharedFiles = async (
  shared: ReadonlyArray<SharedFile>,
  held: ReadonlyArray<{ readonly bytes: number }>,
  release: (files: ReadonlyArray<SharedFile>) => void,
) => {
  const holding = [...held];
  const files: Array<File> = [];
  const refused: Array<Refusal> = [];

  try {
    for (const each of shared) {
      const refusal: Check = (bytes) =>
        admit(holding, [{ name: each.name, bytes }]).refused[0];

      const read =
        refusal(each.size ?? 0) ??
        (await readWithin(each, refusal).catch((): Refusal => ({
          name: each.name,
          why: `Couldn't read ${each.name}. The file is no longer available`,
        })));

      if (!(read instanceof Blob)) {
        refused.push(read);
        continue;
      }

      holding.push({ bytes: read.size });
      files.push(
        new File([read], each.name, { type: mimeOf(each.name, each.type) }),
      );
    }
  } finally {
    release(shared);
  }

  return { files, problems: refusalLines(refused) };
};
