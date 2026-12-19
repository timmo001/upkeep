/**
 * The import's plan, a pure module: for each legacy table, its one
 * disposition (import into a service, roll up into the Log, export then
 * drop, or drop), the service operations it goes through and the rule in
 * plain words, and the row rules the import applies: which runs are
 * notable, which keep a raw log, which items are still open. Nothing here
 * reads a store or names a table in the new one: an import goes only
 * through the operations in `operations`.
 */
import type { Interface as Automations } from "@upkeep/api/automations/Service";
import type { Interface as Coordinators } from "@upkeep/api/coordinators/Service";
import type { Interface as GitHub } from "@upkeep/api/github/Service";
import type { Interface as Held } from "@upkeep/api/held/Service";
import type { Interface as Log } from "@upkeep/api/log/Service";
import type { Interface as Notifier } from "@upkeep/api/notifier/Service";
import type { Interface as Wiki } from "@upkeep/api/wiki/Service";
import type { Interface as Work } from "@upkeep/api/work/Service";

/** The service operations the import writes through, checked against each service's contract. */
export const operations = {
  log: ["append", "keepRaw", "rollUp"],
  held: ["hold"],
  work: ["create", "update", "list"],
  coordinators: ["get", "update", "route"],
  automations: ["setState", "reload"],
  wiki: ["propose"],
  github: [
    "ingest",
    "shepherdList",
    "shepherdAdd",
    "shepherdUpdate",
    "shepherdRecord",
  ],
  notifier: ["subscribe"],
} as const satisfies {
  readonly log: ReadonlyArray<keyof Log>;
  readonly held: ReadonlyArray<keyof Held>;
  readonly work: ReadonlyArray<keyof Work>;
  readonly coordinators: ReadonlyArray<keyof Coordinators>;
  readonly automations: ReadonlyArray<keyof Automations>;
  readonly wiki: ReadonlyArray<keyof Wiki>;
  readonly github: ReadonlyArray<keyof GitHub>;
  readonly notifier: ReadonlyArray<keyof Notifier>;
};

type Operations = typeof operations;

/** `service.operation`, or `landing` for what becomes a wiki file. */
export type Destination =
  | {
      readonly [S in keyof Operations]: `${S}.${Operations[S][number]}`;
    }[keyof Operations]
  | "landing";

export type Disposition = "import" | "roll-up" | "export-drop" | "drop";

export interface TablePlan {
  readonly table: string;
  readonly disposition: Disposition;
  /** Where rows go, for the dispositions that keep them. */
  readonly into: ReadonlyArray<Destination>;
  /** What happens to its rows, and why. */
  readonly rule: string;
}

const keep = (
  table: string,
  into: ReadonlyArray<Destination>,
  rule: string,
): TablePlan => ({ table, disposition: "import", into, rule });

const exported = (table: string, rule: string): TablePlan => ({
  table,
  disposition: "export-drop",
  into: [],
  rule,
});

const dropped = (table: string, rule: string): TablePlan => ({
  table,
  disposition: "drop",
  into: [],
  rule,
});

const rebuilt =
  "Rebuilt by its service after the switch; exported then dropped";

const removed = "Removed in the rebuild; exported then dropped";

const secret = "Its secrets are re-issued, never exported";

export const plans: ReadonlyArray<TablePlan> = [
  {
    table: "runs",
    disposition: "roll-up",
    into: ["log.append", "log.rollUp"],
    rule: "Notable runs become Log rows; the rest roll up into one line per automation per day; queued ones are logged, not replayed",
  },
  keep(
    "log_lines",
    ["log.keepRaw"],
    "Kept as raw logs only for failed or needs-you runs of the last 7 days; the rest exported then dropped",
  ),
  keep(
    "github_events",
    ["github.ingest"],
    "Delivery ids of the last 2 days kept for de-duplication, bodies dropped; older ones dropped",
  ),
  keep(
    "tasks",
    ["work.create", "work.update", "log.append"],
    "Open ones become Work with the coordinator the route gives; ended ones Log rows",
  ),
  keep(
    "entries",
    ["held.hold", "log.append"],
    "Open needs become Held items; every other entry a Log row",
  ),
  keep(
    "skill_changes",
    ["held.hold", "log.append"],
    "Open changes become Held items, serial changes to the same skills collapsed to the newest; the rest Log rows",
  ),
  keep(
    "shepherd_fixes",
    ["held.hold", "log.append"],
    "Fixes held for an answer become Held items; the rest Log rows",
  ),
  keep(
    "wiki_entries",
    ["held.hold", "log.append"],
    "Unfiled and failed entries become wiki-change Held items; filed ones per-day Log roll-ups",
  ),
  keep(
    "notes",
    ["wiki.propose"],
    "Standing notes still in force become wiki proposals held for review, never written to pages",
  ),
  keep(
    "heal_sessions",
    ["log.append"],
    "One Log row per session; one copy of each session export, not several",
  ),
  keep(
    "shepherd_sessions",
    ["log.append"],
    "One Log row per session; one copy of each session export, not several",
  ),
  keep(
    "shepherd_prs",
    ["github.shepherdList", "github.shepherdAdd", "github.shepherdUpdate"],
    "GitHub's Shepherd records, with the setting, hours and original time; branches still waiting for a pull request dropped",
  ),
  keep(
    "shepherd_events",
    ["github.shepherdRecord"],
    "Recorded on the pull request's Shepherd record with their original time",
  ),
  keep(
    "release_reviews",
    ["automations.setState"],
    "Step state `release-review/<repo>@<version>`; a review with no released version exported then dropped",
  ),
  keep(
    "releases",
    ["automations.setState"],
    "Kept as the version its review is filed under; a released version with no review exported then dropped",
  ),
  keep(
    "source_state",
    ["automations.setState"],
    "Step state `source/<repo>`, one value per source",
  ),
  keep(
    "report_definitions",
    ["landing"],
    "Landed as switched-off automation definitions in the wiki",
  ),
  keep(
    "push_subscriptions",
    ["notifier.subscribe"],
    "Subscribed again through the Notifier; the keys are never exported",
  ),
  exported("timeline_items", removed),
  exported("timeline_state", removed),
  exported("proposals", removed),
  exported("assist_drafts", removed),
  exported("assist_media", removed),
  exported("regression_decisions", removed),
  exported("entry_items", removed),
  exported("entry_moves", removed),
  exported("inbox_rules", removed),
  exported("attention_items", rebuilt),
  exported("attention_changes", rebuilt),
  exported("attention_state", rebuilt),
  exported("attention_comments", rebuilt),
  exported("attention_notes", rebuilt),
  exported("attention_details", rebuilt),
  exported("attention_hidden_forever", rebuilt),
  exported("catch_up_marks", rebuilt),
  exported("catch_up_rules", rebuilt),
  exported("catch_up_placements", rebuilt),
  exported("wiki_pages", rebuilt),
  exported("skills_state", rebuilt),
  exported("report_entries", removed),
  exported(
    "repos",
    "Remits and the wiki's repository pages name the tracked repositories now",
  ),
  exported("shepherd_repos", "Shepherd is opt in per pull request now"),
  exported(
    "repo_consumers",
    "The old bump's record of which repositories use each released one, not skill syncs; the new bump step finds consumers by code search on each release",
  ),
  exported("shepherd_repo_hours", "Shepherd is opt in per pull request now"),
  exported("shepherd_control", "Shepherd is paused by the cut itself"),
  exported("shepherd_ended", removed),
  exported("desktop_theme", "Settings are the new store's own"),
  exported("chat_settings", "Settings are the new store's own"),
  exported("push_settings", "Settings are the new store's own"),
  exported("push_seen", "Settings are the new store's own"),
  exported("tokens", secret),
  exported("inbox_pairings", secret),
  exported("push_vapid", secret),
  dropped("parked", "The new gate parks for itself"),
  dropped("paused", "The cut paused everything; the new gate starts clean"),
  dropped("waiting_heals", "Heals are agent steps in the new runs"),
  dropped("held_releases", "Releases are found again by the first run"),
  dropped("worker_agents", "Machines say what they can do when they connect"),
  dropped("schedules", "The new scheduler reads each definition's triggers"),
  dropped("session_moves", "Moves wait on machines that have just been reset"),
  dropped("check_ins", "Each worker reports its own again"),
  dropped("effect_sql_migrations", "The old store's own migration record"),
];

const byTable = new Map(plans.map((plan) => [plan.table, plan]));

/** The plan for a table. One the plan doesn't know is exported, never imported. */
export const planOf = (table: string): TablePlan =>
  byTable.get(table) ?? {
    table,
    disposition: "export-drop",
    into: [],
    rule: "Not in the plan: exported, never imported",
  };

const day = 24 * 60 * 60 * 1000;

/** How long a raw log of a failed or needs-you run is kept. */
export const rawLogDays = 7;

/** How long a delivery id is kept for de-duplication. */
export const deliveryDays = 2;

const rawLogStates: ReadonlySet<string> = new Set(["failed", "needs-you"]);

/** Whether a run's raw log is kept: it failed or needs him, and it's still inside the seven days. */
export const keepsRaw = (
  run: { readonly state: string; readonly at: number },
  now: number,
) => rawLogStates.has(run.state) && now - run.at < rawLogDays * day;

/** When a kept raw log goes. */
export const rawLogUntil = (at: number) => at + rawLogDays * day;

/** Whether a delivery is recent enough to keep its id. */
export const keepsDelivery = (receivedAt: number, now: number) =>
  now - receivedAt < deliveryDays * day;

const unfinished: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "heal-waiting",
  "healing",
  "retrying",
  "with-agent",
]);

const notable: ReadonlySet<string> = new Set([
  "failed",
  "needs-you",
  "fix-pushed",
  "healed",
  "parked",
  "github-down",
]);

export type RunKind = "unfinished" | "notable" | "routine";

/** What a run becomes: unfinished ones are logged, not replayed; notable ones are Log rows for good; the rest roll up. */
export const runKind = (run: {
  readonly state: string;
  readonly attention: number | null | undefined;
}): RunKind => {
  if (unfinished.has(run.state)) return "unfinished";

  return notable.has(run.state) || (run.attention ?? 0) > 0
    ? "notable"
    : "routine";
};

/** An inbox entry still waiting on him: a needs that wasn't dismissed. */
export const entryIsOpen = (entry: {
  readonly kind: string;
  readonly dismissed_at: number | null | undefined;
}) => entry.kind === "needs" && (entry.dismissed_at ?? null) === null;

/** A skill change not yet final. */
export const skillChangeIsOpen = (state: string) =>
  state === "working" ||
  state === "waiting" ||
  state === "applying" ||
  state === "stale";

/** A Shepherd fix held for his answer: finished, asking, not pushed and not settled. */
export const fixIsHeld = (fix: {
  readonly state: string;
  readonly outcome: string | null | undefined;
  readonly pushed: number | null | undefined;
  readonly settled: string | null | undefined;
}) =>
  fix.state === "done" &&
  (fix.outcome === "ask" || fix.outcome === "follow-up") &&
  (fix.pushed ?? 0) === 0 &&
  (fix.settled ?? null) === null;

/** A wiki entry still to file: queued, filing or failed. */
export const wikiEntryIsPending = (state: string) => state !== "filed";

/** A standing note still in force: it has no end, or its end is ahead. */
export const noteIsCurrent = (
  note: {
    readonly expires_at: number | null | undefined;
    readonly stale_at: number | null | undefined;
  },
  now: number,
) =>
  (note.stale_at ?? null) === null &&
  (note.expires_at === null ||
    note.expires_at === undefined ||
    note.expires_at > now);
