/**
 * Every area of the one page, where it sits and how it loads. The shell
 * draws each place from this list, so an area is added by adding its row
 * here, never by a route: the page is one URL, and a sheet opens over it
 * with `?sheet=<id>`.
 *
 * Each area loads on demand (`load`), so the first paint carries only the
 * shell and the areas on screen. An area's module defines its element,
 * `tag`. The areas in the `activity` place aren't drawn by the shell: they
 * are the tabs of the Activity sheet, and a jump to one opens that sheet on
 * its tab. The wiki page
 * sheet is the shell's own, as the Needs-you column's links and the command
 * menu both open pages in it. A launcher is a sheet the command menu offers
 * first; the menu itself is the header's, not an area.
 */
import { sheetName } from "@upkeep/api/pull-requests";

export type Place = "left" | "main" | "right" | "sheet" | "activity";

export interface Area {
  readonly id: string;
  readonly title: string;
  readonly place: Place;
  readonly tag: string;
  /** A sheet the command menu lists first, as its own group. */
  readonly launcher: boolean;
  /** A launcher the left column keeps under Show more. */
  readonly folded?: boolean;
  /** A sheet that is more than a list: about three quarters of the window up to a cap, still over the page (`data-wide` on its `gw-sheet`; the width is one setting in the shell). */
  readonly wide?: boolean;
  /** A bottom sheet that opens at its largest (`data-tall` on its `gw-sheet`). */
  readonly tall?: boolean;
  readonly load: () => Promise<object>;
}

export const areas = [
  {
    id: "sessions",
    title: "Coordinators",
    place: "left",
    tag: "upkeep-sessions",
    launcher: false,
    load: () => import("../sessions/index.ts"),
  },
  {
    id: "chat",
    title: "Chat",
    place: "main",
    tag: "upkeep-chat",
    launcher: false,
    load: () => import("../chat/index.ts"),
  },
  {
    id: "needs",
    title: "Needs you",
    place: "right",
    tag: "upkeep-needs",
    launcher: false,
    load: () => import("../needs/index.ts"),
  },
  {
    id: "live",
    title: "Runs and checks",
    place: "activity",
    tag: "upkeep-live",
    launcher: false,
    load: () => import("../live/index.ts"),
  },
  {
    id: "log",
    title: "Log",
    place: "activity",
    tag: "upkeep-log",
    launcher: false,
    load: () => import("../log/index.ts"),
  },
  {
    id: "just-ask",
    title: "Just ask",
    place: "sheet",
    tag: "upkeep-just-ask",
    // The header's own button opens it, and the command menu lists it first
    launcher: false,
    load: () => import("../light/light.ts"),
  },
  {
    id: "activity",
    title: "Activity",
    place: "sheet",
    tag: "upkeep-activity",
    launcher: true,
    folded: true,
    wide: true,
    load: () => import("../activity/index.ts"),
  },
  {
    id: "decisions",
    title: "Decisions",
    place: "sheet",
    tag: "upkeep-decisions",
    launcher: true,
    wide: true,
    load: () => import("../decisions/index.ts"),
  },
  {
    id: "pull-requests",
    title: sheetName,
    place: "sheet",
    tag: "upkeep-pull-requests",
    launcher: true,
    wide: true,
    tall: true,
    load: () => import("../pull-requests/index.ts"),
  },
  {
    id: "commits",
    title: "Commits",
    place: "sheet",
    tag: "upkeep-commits",
    launcher: true,
    folded: true,
    wide: true,
    load: () => import("../commits/index.ts"),
  },
  {
    id: "work",
    title: "Work",
    place: "sheet",
    tag: "upkeep-work",
    launcher: true,
    folded: true,
    wide: true,
    tall: true,
    load: () => import("../work/index.ts"),
  },
  {
    id: "automations",
    title: "Automations",
    place: "sheet",
    tag: "upkeep-automations",
    launcher: true,
    wide: true,
    tall: true,
    load: () => import("../automations/index.ts"),
  },
  {
    id: "settings",
    title: "Settings",
    place: "sheet",
    tag: "upkeep-settings",
    launcher: true,
    folded: true,
    wide: true,
    load: () => import("../settings/index.ts"),
  },
  {
    id: "review",
    title: "Review",
    place: "sheet",
    tag: "upkeep-review",
    launcher: false,
    wide: true,
    tall: true,
    load: () => import("../review/index.ts"),
  },
  {
    id: "report",
    title: "Reports",
    place: "sheet",
    tag: "upkeep-report",
    launcher: false,
    wide: true,
    load: () => import("../report/index.ts"),
  },
  {
    id: "wiki",
    title: "Wiki",
    place: "sheet",
    tag: "upkeep-wiki",
    launcher: false,
    wide: true,
    load: () => import("./wiki.ts"),
  },
] as const satisfies ReadonlyArray<Area>;

export type AreaId = (typeof areas)[number]["id"];

export type SheetId = Extract<(typeof areas)[number], { place: "sheet" }>["id"];

export const areaOf = (id: string | null | undefined): Area | undefined =>
  areas.find((area) => area.id === id);

export const areasIn = (place: Place): ReadonlyArray<Area> =>
  areas.filter((area) => area.place === place);

export const sheet = (id: string | null | undefined) => {
  const found = areaOf(id);

  return found?.place === "sheet" ? found : undefined;
};

export const isSheet = (id: string | null | undefined): id is SheetId =>
  sheet(id) !== undefined;

/** The sheets offered by name, in the order they show: the command menu's Sheets group and the left column's list are both made from these. */
export const launchers = areas.flatMap((area) =>
  area.launcher
    ? [
        {
          id: area.id,
          title: area.title,
          folded: "folded" in area && area.folded,
        },
      ]
    : [],
);
