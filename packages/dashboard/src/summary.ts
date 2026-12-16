/**
 * The counts the nav's badges and the Home page's tiles show, in one place,
 * so a tile and its badge never disagree. Each takes what a page's atom
 * holds and gives numbers; the Attention page's scope rules live here too, so
 * Home counts what that page shows when it opens.
 */
import type { Domain } from "@upkeep/api";
import { impactTone } from "./ui.ts";

/** Which side of the Attention page shows: work, personal or both. */
export type Scope = "work" | "personal" | "all";

/**
 * The scope the Attention page opens on: work during work time, personal
 * outside it, and both when the worker hasn't said.
 */
export const defaultScope = (page: Domain.Attention): Scope => {
  if (page.workTime === null) return "all";

  return page.workTime ? "work" : "personal";
};

/**
 * Whether an item shows in a scope. Crossover, personal work that touches
 * work, is personal, and shows under Work too, folded away.
 */
export const inScope = (
  item: { readonly work: boolean; readonly crossover: boolean },
  scope: Scope,
) =>
  scope === "all" ||
  (scope === "work" ? item.work || item.crossover : !item.work);

/** Whether an item is crossover folded away under Work, not in its section. */
export const aside = (item: Domain.AttentionItem, scope: Scope) =>
  scope === "work" && item.crossover && !item.work;

/**
 * How many items of each section the Attention page shows when it opens:
 * its default scope, every area and label, hidden and crossover left out.
 */
export const attentionCounts = (page: Domain.Attention) => {
  const scope = defaultScope(page);

  const shown = page.items.filter(
    (item) => !item.hidden && inScope(item, scope) && !aside(item, scope),
  );

  const of = (section: Domain.AttentionSection) =>
    shown.filter((item) => item.section === section).length;

  return {
    needsYou: of("needs-you"),
    approve: of("approve"),
    decide: of("decide"),
    review: of("review"),
    blocked: of("blocked"),
  };
};

/** How many held skill changes wait for approval. */
export const skillsWaiting = (skills: Domain.SkillsPage) =>
  skills.changes.filter((change) => change.state === "waiting").length;

/**
 * What of Shepherd's waits on you: fixes held for your answer, someone
 * else's pull requests waiting for a setting, and stopped ones.
 */
export const shepherdWaiting = (shepherd: Domain.Shepherd) =>
  shepherd.held.filter((fix) => fix.answer === null).length +
  shepherd.prs.filter((pr) => pr.confirm || pr.state === "stopped").length;

/** A count beside a nav link or on a tile, in its colour, and what it counts. */
export interface Badge {
  readonly count: number;
  readonly tone: string;
  readonly label: string;
}

/** Repositories with changes worth a release, by the release they suggest. */
export const releasesDue = (
  releases: Domain.ReleasesPage,
): ReadonlyArray<Badge> => {
  const due = releases.repos.filter((entry) => entry.needsRelease);

  return (["major", "minor", "patch"] as const).map((impact) => ({
    count: due.filter((entry) => entry.snapshot?.suggestion === impact).length,
    tone: impactTone[impact],
    label: impact,
  }));
};

/** Failed runs waiting on you, from the status; a permission prompt isn't one. */
export const failuresWaiting = (status: Domain.Status) =>
  status.needs.filter(
    (need) => need.kind === "needs" && need.prompt === undefined,
  ).length;

/** Jobs that stopped themselves, and ones you paused. */
export const jobsHeld = (jobs: ReadonlyArray<Domain.JobStatus>) => ({
  parked: jobs.filter((job) => job.parked !== null).length,
  paused: jobs.filter((job) => job.paused !== null).length,
});
