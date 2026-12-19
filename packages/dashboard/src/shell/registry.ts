/**
 * Every area of the one page, where it sits and how it loads. The shell
 * draws each place from this list, so an area is added by adding its row
 * here, never by a route: the page is one URL, and a sheet opens over it
 * with `?sheet=<id>`.
 *
 * Each area loads on demand (`load`), so the first paint carries only the
 * shell and the areas on screen. An area's module defines its element,
 * `tag`. The placeholders are replaced by C1-C3 in wave 5; the wiki page
 * sheet is the shell's own, as the rail's knowledge list and Search both
 * open pages in it.
 */
export type Place = "left" | "main" | "right" | "sheet";

export interface Area {
  readonly id: string;
  readonly title: string;
  readonly place: Place;
  readonly tag: string;
  /** A sheet the header offers a button for. */
  readonly launcher: boolean;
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
    id: "rail",
    title: "Coordinator",
    place: "right",
    tag: "upkeep-rail",
    launcher: false,
    load: () => import("../rail/index.ts"),
  },
  {
    id: "live",
    title: "Now",
    place: "right",
    tag: "upkeep-live",
    launcher: false,
    load: () => import("../live/index.ts"),
  },
  {
    id: "github",
    title: "GitHub",
    place: "right",
    tag: "upkeep-github",
    launcher: false,
    load: () => import("../github/index.ts"),
  },
  {
    id: "log",
    title: "Log",
    place: "right",
    tag: "upkeep-log",
    launcher: false,
    load: () => import("../log/index.ts"),
  },
  {
    id: "decisions",
    title: "Decisions",
    place: "sheet",
    tag: "upkeep-decisions",
    launcher: true,
    load: () => import("../decisions/index.ts"),
  },
  {
    id: "work",
    title: "Work",
    place: "sheet",
    tag: "upkeep-work",
    launcher: true,
    load: () => import("../work/index.ts"),
  },
  {
    id: "automations",
    title: "Automations",
    place: "sheet",
    tag: "upkeep-automations",
    launcher: true,
    load: () => import("../automations/index.ts"),
  },
  {
    id: "settings",
    title: "Settings",
    place: "sheet",
    tag: "upkeep-settings",
    launcher: true,
    load: () => import("../settings/index.ts"),
  },
  {
    id: "search",
    title: "Search",
    place: "sheet",
    tag: "upkeep-search",
    launcher: true,
    load: () => import("../search/index.ts"),
  },
  {
    id: "wiki",
    title: "Wiki page",
    place: "sheet",
    tag: "upkeep-wiki",
    launcher: false,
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
