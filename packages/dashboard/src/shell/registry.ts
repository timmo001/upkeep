/**
 * Every area of the one page, where it sits and how it loads. The shell
 * draws each place from this list, so an area is added by adding its row
 * here, never by a route: the page is one URL, and a sheet opens over it
 * with `?sheet=<id>`.
 *
 * Each area loads on demand (`load`), so the first paint carries only the
 * shell and the areas on screen. An area's module defines its element,
 * `tag`. The placeholders are replaced by C1-C3 in wave 5.
 */
export type Place = "left" | "main" | "right" | "sheet";

export interface Area {
  readonly id: string;
  readonly title: string;
  readonly place: Place;
  readonly tag: string;
  readonly load: () => Promise<object>;
}

export const areas: ReadonlyArray<Area> = [
  {
    id: "sessions",
    title: "Coordinators",
    place: "left",
    tag: "upkeep-sessions",
    load: () => import("../sessions/index.ts"),
  },
  {
    id: "chat",
    title: "Chat",
    place: "main",
    tag: "upkeep-chat",
    load: () => import("../chat/index.ts"),
  },
  {
    id: "rail",
    title: "Coordinator",
    place: "right",
    tag: "upkeep-rail",
    load: () => import("../rail/index.ts"),
  },
  {
    id: "live",
    title: "Now",
    place: "right",
    tag: "upkeep-live",
    load: () => import("../live/index.ts"),
  },
  {
    id: "github",
    title: "GitHub",
    place: "right",
    tag: "upkeep-github",
    load: () => import("../github/index.ts"),
  },
  {
    id: "log",
    title: "Log",
    place: "right",
    tag: "upkeep-log",
    load: () => import("../log/index.ts"),
  },
  {
    id: "automations",
    title: "Automations",
    place: "sheet",
    tag: "upkeep-automations",
    load: () => import("../automations/index.ts"),
  },
  {
    id: "work",
    title: "Work",
    place: "sheet",
    tag: "upkeep-work",
    load: () => import("../work/index.ts"),
  },
  {
    id: "decisions",
    title: "Decisions",
    place: "sheet",
    tag: "upkeep-decisions",
    load: () => import("../decisions/index.ts"),
  },
  {
    id: "settings",
    title: "Settings",
    place: "sheet",
    tag: "upkeep-settings",
    load: () => import("../settings/index.ts"),
  },
  {
    id: "search",
    title: "Search",
    place: "sheet",
    tag: "upkeep-search",
    load: () => import("../search/index.ts"),
  },
];

export const areasIn = (place: Place) =>
  areas.filter((area) => area.place === place);

export const sheet = (id: string | undefined) =>
  areas.find((area) => area.place === "sheet" && area.id === id);
