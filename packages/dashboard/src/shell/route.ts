/**
 * Going to one of the dashboard's own addresses from inside the page: a
 * tapped notification or shortcut in the Android app, or a link in a report.
 */
import { pushDetail, pushSheet } from "./entry.ts";

/**
 * Shows an address on the page's own origin the way Back and Forward do: the
 * address changes and the page follows it (`App`'s `popstate`), with no
 * reload. A link to another page of the server is loaded.
 */
export const followAddress = (url: URL) => {
  if (url.pathname !== location.pathname) {
    location.assign(url);

    return;
  }

  const here = new URLSearchParams(location.search);

  const keep = (keys: ReadonlyArray<string>) => {
    for (const key of keys) {
      const value = here.get(key);

      if (value !== null) url.searchParams.set(key, value);
    }
  };

  // A link that names no chat (a sheet alone) leaves the open one as it is
  if (!url.searchParams.has("coordinator") && !url.searchParams.has("session"))
    keep(["coordinator", "session"]);

  // Which server an embedded page talks to is the page's, not the link's
  keep(["server", "rpc"]);

  if (url.href === location.href) return;

  const sheet = url.searchParams.get("sheet");

  if (sheet === null) history.pushState(null, "", url);
  else if (sheet === here.get("sheet")) pushDetail({}, url);
  else pushSheet(here.get("sheet") ?? "page", url);

  window.dispatchEvent(new PopStateEvent("popstate"));
};
