/**
 * The one way a link leaves a page of the dashboard: it opens as a tab inside
 * the app rather than a browser window, which on a remote desktop opens on
 * the wrong screen. A page that shows the tabs calls `hostLinkTabs`, which
 * routes every external link click here, so markdown, task sheets, threads and
 * chat messages need no handler of their own, and `openLink` is for the code
 * that opens one itself.
 */
import { Atom } from "effect/reactivity";
import { registry } from "./AtomController.ts";
import { linkLabel, tabbable } from "./link-names.ts";

/** One open tab: a page the app was asked to open. */
export interface LinkTab {
  readonly url: string;
  readonly label: string;
}

/** The open tabs, in the order they were opened. */
export const linkTabs = Atom.make<ReadonlyArray<LinkTab>>([]);

/** The shown tab's address, or an empty string when there is none. */
export const activeLinkTab = Atom.make("");

/** How many tabs are open, for the one thing that only shows a count. */
export const linkTabCount = Atom.make((get) => get(linkTabs).length);

/** Counts each ask to show the tabs, so the chat can open its sheet. */
export const linkSheetRequest = Atom.make(0);

/** Open an address as a tab, or switch to it when it already is one. */
export const openLink = (href: string) => {
  if (hosts === 0) {
    window.open(href, "_blank", "noopener,noreferrer");

    return;
  }

  const url = new URL(href, location.href).href;
  const open = registry.get(linkTabs);

  if (!open.some((tab) => tab.url === url)) {
    registry.set(linkTabs, [...open, { url, label: linkLabel(url) }]);
  }

  registry.set(activeLinkTab, url);
  registry.set(linkSheetRequest, registry.get(linkSheetRequest) + 1);
};

/** Close a tab, moving to the one beside it when it was the one shown. */
export const closeLinkTab = (url: string) => {
  const open = registry.get(linkTabs);
  const at = open.findIndex((tab) => tab.url === url);

  if (at === -1) return;

  const rest = open.filter((tab) => tab.url !== url);

  registry.set(linkTabs, rest);

  if (registry.get(activeLinkTab) === url) {
    registry.set(activeLinkTab, (rest[at] ?? rest[at - 1])?.url ?? "");
  }
};

/**
 * The tab a click on a link asks for: an `http(s)` link that opens a new
 * window and isn't marked `data-external`, pressed without a modifier key so
 * a held Ctrl or Shift still sends it to the browser.
 */
export const clickedLink = (event: MouseEvent) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return undefined;
  }

  const anchor = event
    .composedPath()
    .find(
      (node) =>
        node instanceof HTMLElement &&
        node.getAttribute("target") === "_blank" &&
        (node instanceof HTMLAnchorElement ||
          (node.localName === "gw-button" && node.hasAttribute("href"))),
    );

  if (!(anchor instanceof HTMLElement)) return undefined;

  const href =
    anchor instanceof HTMLAnchorElement
      ? anchor.href
      : (anchor.getAttribute("href") ?? "");

  if (anchor.hasAttribute("data-external") || !tabbable(href)) {
    return undefined;
  }

  return new URL(href, location.href).href;
};

let hosts = 0;

/**
 * A page that shows the tabs calls this while it's on screen, which also
 * starts routing clicks to them; with none showing, links open as they would
 * in a browser. Returns what to call when the page goes.
 */
export const hostLinkTabs = () => {
  hosts += 1;
  installLinkHandler();

  return () => {
    hosts -= 1;
  };
};

let installed = false;

/** Route every external link click on the page to a tab, once. */
const installLinkHandler = () => {
  if (installed) return;

  installed = true;
  document.addEventListener(
    "click",
    (event) => {
      if (hosts === 0) return;

      const href = clickedLink(event);

      if (href === undefined) return;

      event.preventDefault();
      openLink(href);
    },
    false,
  );
};
