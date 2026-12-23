/**
 * Shares from other apps: the Android app's Share menu, through its shell, and
 * the installed web app's share target. One can arrive before the page that
 * takes it is drawn, so they're held here until `takePendingShares` asks.
 */
import type { ShellShare } from "@timmo001/groundwork-mobile/view";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";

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

/** The coordinators a share or an ask can go to: the active ones, General first then by name. */
export const shareCoordinators = (coordinators: Iterable<Coordinator>) =>
  [...coordinators]
    .filter((coordinator) => coordinator.state === "active")
    .toSorted(
      (a, b) =>
        Number(b.id === "general") - Number(a.id === "general") ||
        a.name.localeCompare(b.name),
    );

/** The id of the launcher's sharing shortcut for a coordinator, which a share sent to it carries back. */
export const shareShortcutId = (coordinator: Pick<Coordinator, "id">) =>
  `share:${coordinator.id}`;
