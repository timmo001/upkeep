/**
 * Putting a kept item on the sheet: which sites make it work, personal or
 * crossover (or leave it out), and its section, hiding and Shepherd state at
 * this moment. Pure, so what the sheet shows follows from what's stored.
 */
import {
  type PullRequestFound,
  type PullRequestItem,
  type PullRequestSettings,
  order,
  type Section,
  sections,
  type ShepherdState,
} from "@upkeep/api/pull-requests";
import { fingerprintOf, onSite, sectionOf } from "./classify.ts";

/** A page, or its repository's, is on one of these sites. A notification's page can be the repository's notifications, so its repository's is matched too. */
export const matches = (
  item: Pick<PullRequestFound, "url" | "repo">,
  sites: ReadonlyArray<string>,
) =>
  onSite(item.url, sites) || onSite(`https://github.com/${item.repo}`, sites);

/**
 * What the settings make of a read item: left out by its site (null), else
 * work, crossover or personal. Personal work that touches work, by its site
 * or an integration the user maintains (`owned`, as `integration: <name>`
 * labels in lower case), is personal first, even on a work site. The
 * fingerprint is made again, since both are part of it. An item is work when
 * its site is one of the settings' or its repository is one the work
 * coordinator holds (`workRepos`), which is how a held decision's area is
 * told too.
 */
export const finish = (
  item: PullRequestFound,
  settings: PullRequestSettings,
  owned: ReadonlySet<string>,
  workRepos: ReadonlySet<string> = new Set(),
): PullRequestFound | null => {
  if (matches(item, settings.exclude)) return null;

  const crossover =
    matches(item, settings.crossover.sites) ||
    item.labels.some((label) => owned.has(label.toLowerCase()));

  const placed: PullRequestFound = {
    ...item,
    crossover,
    work:
      !crossover && (workRepos.has(item.repo) || matches(item, settings.work)),
  };

  return { ...placed, fingerprint: fingerprintOf(placed) };
};

/** How an item stands with the user's hiding. */
export interface Hiding {
  readonly mode: "until-changed" | "forever";
  /** The item's fingerprint when it was hidden. */
  readonly fingerprint: string;
}

export interface Stored {
  readonly found: PullRequestFound;
  readonly firstSeen: number;
  readonly changedAt: number;
}

export interface Context {
  readonly now: number;
  readonly staleDays: number;
  readonly shepherd: ShepherdState | null;
  readonly hiding: Hiding | undefined;
}

/** A stored item as the sheet shows it now. */
export const itemOf = (stored: Stored, context: Context): PullRequestItem => ({
  ...stored.found,
  section: sectionOf(
    { ...stored.found, shepherd: context.shepherd !== null },
    context.now,
    context.staleDays,
  ),
  firstSeen: stored.firstSeen,
  changedAt: stored.changedAt,
  hidden:
    context.hiding?.mode === "until-changed" &&
    context.hiding.fingerprint === stored.found.fingerprint,
  hiddenForever: context.hiding?.mode === "forever",
  shepherd: context.shepherd,
});

const sectionRank = (section: Section) => sections.indexOf(section);

/** Items in the sheet's order: by section, then each section's own sort. */
export const sorted = (
  items: ReadonlyArray<PullRequestItem>,
): ReadonlyArray<PullRequestItem> =>
  items.toSorted(
    (a, b) =>
      sectionRank(a.section) - sectionRank(b.section) || order(a.section)(a, b),
  );
