/**
 * The dashboard's links, relative to the page's base so they work at `/` and
 * under Home Assistant ingress alike. Kept apart from `upkeep.ts`, which
 * reads the page as it loads, so the quick search's index can use them in a
 * test.
 */

/** The one-page dashboard: chat with the general agent, status, tasks and Inbox. */
export const chatHref = "./";

/** The Capture sheet over the one-page dashboard. */
export const captureHref = "capture";

export const jobsHref = "jobs";

export const runsHref = "runs";

export const reposHref = "repos";

export const attentionHref = "attention";

/**
 * An Attention item's own page, by its GitHub URL, or undefined for one that
 * isn't a pull request or issue, such as a notification on a discussion.
 */
export const attentionItemHref = (url: string) => {
  const path =
    /^https:\/\/github\.com\/([^/]+\/[^/]+\/(?:pull|issues)\/\d+)$/.exec(
      url,
    )?.[1];

  return path === undefined ? undefined : `attention/${path}`;
};

export const activityHref = "activity";

export const skillsHref = "skills";

export const releasesHref = "releases";

export const shepherdHref = "shepherd";

export const sourcesHref = "sources";

export const proposalsHref = "proposals";

export const reportsHref = "reports";

/** One report's page, by its slug ID, optionally selecting a past entry. */
export const reportHref = (id: string, entry?: string) =>
  `reports/${encodeURIComponent(id)}${entry === undefined || entry === "" ? "" : `?entry=${encodeURIComponent(entry)}`}`;

export const wikiHref = "wiki";

/** The wiki's Log tab, which is how its `log` page reads. */
export const wikiLogHref = "wiki/log";

/** The wiki's gaps: what its pages mark `> [!TODO]`, still to be filled in. */
export const wikiGapsHref = "wiki/gaps";

/** The wiki's Sent tab: what was sent for it and how each was filed. */
export const wikiSentHref = "wiki/sent";

/** One group of the wiki's pages, by its key, such as `kind/spec`. */
export const wikiGroupHref = (group: string) =>
  `wiki/${group.split("/").map(encodeURIComponent).join("/")}`;

/** The wiki's own pages, which its views show best. */
const wikiTabPages = new Map([
  ["index", wikiHref],
  ["log", wikiLogHref],
]);

/**
 * A wiki page's own page, by its path such as `sources/wcag-2-2`. The index
 * is the Pages tab and the log the Log tab.
 */
export const wikiPageHref = (path: string) =>
  wikiTabPages.get(path) ??
  `wiki/${path.split("/").map(encodeURIComponent).join("/")}`;

/** One of Shepherd's pull requests, by its ID. */
export const shepherdPrHref = (id: string) =>
  `shepherd/${encodeURIComponent(id)}`;

/** A repository's release comparison, by `owner/name`. */
export const releaseHref = (repo: string) =>
  `releases/${repo.split("/").map(encodeURIComponent).join("/")}`;

/** A tracked repository's page, by `owner/name`. */
export const repoHref = (repo: string) =>
  `repos/${repo.split("/").map(encodeURIComponent).join("/")}`;

export const jobHref = (id: string) => `jobs/${encodeURIComponent(id)}`;

/** One coordinator task's sheet over the one page, by its ID. */
export const taskHref = (id: string) => `tasks/${encodeURIComponent(id)}`;

/** One Plannotator Inbox thread's sheet over the one page, by its ID. */
export const threadHref = (id: string) => `threads/${encodeURIComponent(id)}`;

export const runHref = (id: string) => `runs/${encodeURIComponent(id)}`;
