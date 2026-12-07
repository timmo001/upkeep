/**
 * The dashboard's links, relative to the page's base so they work at `/` and
 * under Home Assistant ingress alike. Kept apart from `upkeep.ts`, which
 * reads the page as it loads, so the quick search's index can use them in a
 * test.
 */

export const homeHref = "./";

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

export const wikiHref = "wiki";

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

export const runHref = (id: string) => `runs/${encodeURIComponent(id)}`;
