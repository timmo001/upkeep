/**
 * The dashboard's build version and how it names it to the server (release-17:
 * 3l): in `clientVersionHeader` over HTTP, and as the same query parameter on
 * the socket's address, since a browser can't set a header on a WebSocket. A
 * `dev` build, from source and in tests, names none, which no server holds to
 * a version. Free of the page, so the service worker can use it too.
 */
import { clientVersionHeader } from "@upkeep/api/protocol";
import { sameBuild } from "@upkeep/api/swap";

export const buildVersion = (() => {
  try {
    return process.env.UPKEEP_BUILD_VERSION ?? "dev";
  } catch {
    // A service worker's bundle has no `process`
    return "dev";
  }
})();

export const versionHeaders: Readonly<Record<string, string>> =
  buildVersion === "dev" ? {} : { [clientVersionHeader]: buildVersion };

export const versionQuery =
  buildVersion === "dev"
    ? ""
    : `?${new URLSearchParams(versionHeaders).toString()}`;

/** Whether the page was built from another commit than the server running `running`, neither being `dev`: a swapped build and the package of its commit are one. */
export const isOtherBuild = (running: string, own: string = buildVersion) =>
  own !== "dev" && running !== "dev" && !sameBuild(own, running);
