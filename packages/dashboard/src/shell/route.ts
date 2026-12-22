/**
 * Going to one of the dashboard's own addresses from inside the page: a
 * tapped notification or shortcut in the Android app, or a link in a report.
 */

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

  // A link that names no chat (a sheet alone) leaves the open one as it is
  if (!url.searchParams.has("coordinator") && !url.searchParams.has("session"))
    for (const key of ["coordinator", "session"]) {
      const open = new URLSearchParams(location.search).get(key);

      if (open !== null) url.searchParams.set(key, open);
    }

  if (url.href === location.href) return;

  history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
};
