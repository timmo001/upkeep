/** What a link is called and whether it opens in a tab, with no page to read from. */
import { Domain } from "@upkeep/api";

/** Whether an address is one the app opens in a tab: a plain web address. */
export const tabbable = (href: string) => {
  try {
    const url = new URL(href, globalThis.location?.href);

    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

/** A short name for a tab: `owner/repo#12` for GitHub, `Inbox <id>` for an Inbox thread, else the host and path. */
export const linkLabel = (href: string) => {
  try {
    const url = new URL(href);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    const thread = Domain.inboxThreadIdOf(href);

    if (thread !== null) return `Inbox ${thread}`;

    if (url.hostname === "github.com" && parts.length >= 4) {
      const [owner, repo, kind, id] = parts;

      if (kind === "pull" || kind === "issues" || kind === "discussions") {
        return `${owner}/${repo}#${id}`;
      }

      if (kind === "actions" && parts[3] === "runs") {
        return `${owner}/${repo} run ${parts[4] ?? ""}`.trim();
      }
    }

    if (url.hostname === "github.com" && parts.length >= 2) {
      return `${parts[0]}/${parts[1]}`;
    }

    const path = url.pathname === "/" ? "" : url.pathname;

    return `${url.hostname}${path}`;
  } catch {
    return href;
  }
};
