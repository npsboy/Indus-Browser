// What main tells this window about its pages (tabs:event), the keyboard shortcuts it
// forwards (browser commands), and the agent's requests to reload / close the active tab.
// Subscribed once, when App first imports this module. (Tabs pages open themselves, with
// target=_blank, window.open or Ctrl/middle-click, are placed by main: TabManager.openFromPage.)
import { BOOKMARKS_URL, CLEAR_DATA_URL, DOWNLOADS_URL, HISTORY_URL, NEW_TAB_URL, isBookmarksUrl, isDownloadsUrl, isHistoryUrl, isInternalUrl, isSettingsUrl } from "./internalUrls";
import { IS_INCOGNITO } from "./windowConfig";
import { openPageContextMenu } from "./contextMenus";
import {
  activateTab, addTab, changeActiveZoom, closeTab, dismissTransientUi, goBack, goForward, openDevToolsForTab,
  openFindBar, openSingletonTab, performFind, reloadActiveTab, reopenClosedTab, stopActiveTab, toggleDevToolsForTab,
} from "./tabActions";
import { getActiveTab, getLiveTabs } from "../stores/tabsStore";
import { recordHistoryTitle, recordHistoryVisit } from "../stores/historyStore";
import { showZoomBubble, useChromeStore } from "../stores/chromeStore";
import { toggleBookmark } from "../stores/localDataStore";
import { markDevToolsClosed } from "../stores/devtoolsStore";
import { focusAddressBar, getAddressInput, leaveAddressBar } from "../stores/omniboxStore";

function handlePageEvent(event: TabEvent) {
  const isActive = getActiveTab()?.id === event.tabId;
  switch (event.type) {
    case "visit":
      recordHistoryVisit(event.url);
      break;
    case "title":
      // Main names its newest history entry; `history:changed` updates this window's copy.
      recordHistoryTitle(event.url, event.title);
      break;
    case "context-menu":
      openPageContextMenu(event.tabId, event.params);
      break;
    case "hover-url":
      if (isActive) useChromeStore.setState({ hoverUrl: event.url || "" });
      break;
    case "found":
      if (isActive) useChromeStore.setState({ findMatches: { activeMatch: event.activeMatch, matches: event.matches } });
      break;
    case "zoom-bubble":
      showZoomBubble();
      break;
    case "devtools-closed":
      markDevToolsClosed(event.tabId);
      break;
    case "mouse":
      useChromeStore.setState({ mousePos: { x: Math.round(event.x), y: Math.round(event.y) } });
      break;
    case "page-focus": {
      // Like clicking a <webview> used to: the UI's focused element lets go, so it
      // doesn't take focus back when the window does.
      const el = document.activeElement as HTMLElement | null;
      if (el && el === getAddressInput()) leaveAddressBar();
      if (el && el !== document.body) el.blur();
      break;
    }
  }
}

// ---- Keyboard shortcuts (forwarded from the main process) -----------------------------
function handleBrowserCommand(name: string, arg?: number) {
  const live = getLiveTabs();
  const activeTab = live.find((t) => t.isActive);

  switch (name) {
    case "new-tab":
      addTab(NEW_TAB_URL);
      break;
    case "reopen-closed-tab":
      reopenClosedTab();
      break;
    case "close-tab":
      if (activeTab) closeTab(activeTab.id);
      break;
    case "reload":
      reloadActiveTab();
      break;
    case "hard-reload":
      reloadActiveTab(true);
      break;
    case "zoom-in":
      changeActiveZoom(1);
      break;
    case "zoom-out":
      changeActiveZoom(-1);
      break;
    case "zoom-reset":
      changeActiveZoom(0);
      break;
    case "find":
      openFindBar();
      break;
    case "find-next":
    case "find-prev": {
      const { showFindBar, findQuery } = useChromeStore.getState();
      if (showFindBar && findQuery) performFind(findQuery, name === "find-next", true);
      else openFindBar();
      break;
    }
    case "focus-address":
      focusAddressBar(true);
      break;
    case "history":
      if (!IS_INCOGNITO) openSingletonTab(HISTORY_URL, isHistoryUrl);
      break;
    case "site-data":
      openSingletonTab(CLEAR_DATA_URL, isSettingsUrl);
      break;
    case "downloads":
      if (!IS_INCOGNITO) openSingletonTab(DOWNLOADS_URL, isDownloadsUrl);
      break;
    case "bookmarks":
      if (!IS_INCOGNITO) openSingletonTab(BOOKMARKS_URL, isBookmarksUrl);
      break;
    case "fullscreen":
      window.api?.toggleFullscreen();
      break;
    case "print":
      if (activeTab && !isInternalUrl(activeTab.url)) window.api?.tabs.pageCommand(activeTab.id, "print");
      break;
    case "save-page":
      if (activeTab && !isInternalUrl(activeTab.url)) window.api?.tabs.pageCommand(activeTab.id, "savePage");
      break;
    case "bookmark":
      if (!IS_INCOGNITO && activeTab && !isInternalUrl(activeTab.url)) toggleBookmark(activeTab.url, activeTab.title || activeTab.url);
      break;
    case "back":
      goBack();
      break;
    case "forward":
      goForward();
      break;
    case "next-tab":
    case "prev-tab": {
      if (!activeTab || live.length < 2) break;
      const step = name === "next-tab" ? 1 : -1;
      const index = live.indexOf(activeTab);
      activateTab(live[(index + step + live.length) % live.length].id);
      break;
    }
    case "select-tab": {
      if (!arg) break;
      const target = arg === 9 ? live[live.length - 1] : live[arg - 1];
      if (target) activateTab(target.id);
      break;
    }
    case "devtools":
      if (!activeTab) break;
      // Ctrl+Shift+C only ever opens (it's "inspect element" in Chrome).
      if (arg === 1) openDevToolsForTab(activeTab.id);
      else toggleDevToolsForTab(activeTab.id);
      break;
    case "escape":
      dismissTransientUi();
      if (activeTab?.isLoading && !isInternalUrl(activeTab.url)) stopActiveTab();
      break;
  }
}

const offs = [
  window.api?.tabs.onEvent(handlePageEvent),
  window.api?.onBrowserCommand(handleBrowserCommand),
  window.api?.onAgentReloadActiveTab(() => reloadActiveTab()),
  window.api?.onAgentCloseActiveTab(() => {
    const activeTab = getActiveTab();
    if (activeTab) closeTab(activeTab.id);
  }),
];
import.meta.hot?.dispose(() => offs.forEach((off) => off?.()));
