/**
 * The Upkeep button is on only on GitHub issue and pull request pages, and
 * "Assist with Upkeep…" on the right-click menu of those pages and of links
 * to them opens the same popup for the page or link.
 */
import { assistTarget, pendingTarget } from "./upkeep";

const PAGE_MENU = "assist-page";

const LINK_MENU = "assist-link";

const GITHUB_PAGES = "https://github.com/*";

const ISSUES_AND_PULLS = [
  "https://github.com/*/*/issues/*",
  "https://github.com/*/*/pull/*",
];

const refreshTab = async (tab: chrome.tabs.Tab | undefined) => {
  if (tab?.id === undefined) return;

  if (assistTarget(tab.url) === undefined) {
    await chrome.action.disable(tab.id);
    await chrome.action.setTitle({
      tabId: tab.id,
      title: "Upkeep works on GitHub issues and pull requests",
    });

    return;
  }

  await chrome.action.enable(tab.id);
  await chrome.action.setTitle({ tabId: tab.id, title: "Assist with Upkeep" });
};

const refreshActiveTab = async () => {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });

  await refreshTab(tab);
};

const setUp = () => {
  chrome.contextMenus.removeAll(() => {
    // On an issue or pull request itself, and on a link to one anywhere on GitHub
    chrome.contextMenus.create({
      id: PAGE_MENU,
      title: "Assist with Upkeep…",
      contexts: ["page", "frame", "selection"],
      documentUrlPatterns: ISSUES_AND_PULLS,
    });
    chrome.contextMenus.create({
      id: LINK_MENU,
      title: "Assist with Upkeep…",
      contexts: ["link"],
      documentUrlPatterns: [GITHUB_PAGES],
      targetUrlPatterns: ISSUES_AND_PULLS,
    });

    void refreshActiveTab();
  });

  void chrome.action.disable();
};

chrome.runtime.onInstalled.addListener(setUp);

chrome.runtime.onStartup.addListener(setUp);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const target =
    info.menuItemId === LINK_MENU
      ? assistTarget(info.linkUrl)
      : info.menuItemId === PAGE_MENU
        ? assistTarget(info.pageUrl)
        : undefined;

  if (target === undefined || tab?.id === undefined) return;

  const { id, windowId } = tab;

  // The button is off on a page that isn't an issue or pull request itself
  void chrome.storage.session
    .set({ [pendingTarget]: target })
    .then(() => chrome.action.enable(id))
    .then(() => chrome.action.openPopup({ windowId }));
});

chrome.tabs.onActivated.addListener(() => void refreshActiveTab());

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.url !== undefined || change.status === "complete")
    void refreshTab(tab);
});

chrome.windows.onFocusChanged.addListener(() => void refreshActiveTab());
