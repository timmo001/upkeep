/**
 * The sheet, or the item in it, last open in this page, read off the address as
 * it changes. It's kept in memory only, and one at a time.
 */
import { isSheet, type SheetId } from "../shell/registry.ts";

export interface Viewed {
  readonly sheet: SheetId;
  /** The address parameter naming the item, and the item, when one was open. */
  readonly item?: { readonly param: string; readonly id: string };
}

/** The parameters a sheet names its open item by. */
const params: Readonly<Partial<Record<SheetId, ReadonlyArray<string>>>> = {
  activity: ["entry", "live"],
  automations: ["automation"],
  commits: ["commit"],
  decisions: ["held"],
  "pull-requests": ["item"],
  report: ["id"],
  review: ["held"],
  wiki: ["path"],
  work: ["work"],
};

/** Sheets that are no view of anything in Upkeep. */
const ignored: ReadonlySet<SheetId> = new Set(["just-ask", "settings"]);

let last: Viewed | undefined;

/** The sheet open now, so going back to its list keeps the item read there. */
let visiting: SheetId | undefined;

const look = () => {
  const query = new URL(location.href).searchParams;
  const sheet = query.get("sheet");

  if (!isSheet(sheet)) {
    visiting = undefined;

    return;
  }

  if (ignored.has(sheet)) return;

  const item = (params[sheet] ?? []).flatMap((param) => {
    const id = query.get(param);

    return id === null || id === "" ? [] : [{ param, id }];
  })[0];

  if (item !== undefined) last = { sheet, item };
  else if (visiting !== sheet || last?.sheet !== sheet) last = { sheet };

  visiting = sheet;
};

// The one signal for every way the address changes, `replaceState` included
if ("navigation" in window) {
  window.navigation.addEventListener("currententrychange", look);
  look();
}

export const lastViewed = () => last;
