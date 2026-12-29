// What the browser UI asks of its tabs: open, switch, close, navigate, zoom, find, DevTools,
// site data. Main does the work (window.api.tabs) and sends back its new state.
import { focusUiElement } from "./overlayDocs";
import { isInternalUrl, isNewTabUrl } from "./internalUrls";
import { hostnameOf, siteOf } from "./url";
import { getActiveTab, getGroups, getLiveTabs, getTabs, getWebContentsIdForTab, isClosing, markTabClosing, useTabsStore } from "../stores/tabsStore";
import { focusAddressBar, guardAddressForNewTab, omniboxEditing, setAddressBarValue, useOmniboxStore } from "../stores/omniboxStore";
import { showZoomBubble, useChromeStore } from "../stores/chromeStore";
import { disposeDevTools, isDevToolsOpen, markDevToolsClosed, requestDevTools } from "../stores/devtoolsStore";

// ---- Switching ---------------------------------------------------------------

export function activateTab(targetId: string) {
  window.api?.tabs.activate(targetId);
  focusTabContent(targetId);
}

/** Like Chrome: switching to a page focuses the page, a New Tab focuses the omnibox. */
export function focusTabContent(tabId: string) {
  window.requestAnimationFrame(() => {
    const tab = getTabs().find((t) => t.id === tabId);
    if (tab && isNewTabUrl(tab.url)) {
      focusAddressBar(true);
      return;
    }
    window.api?.tabs.focusPage(tabId);
  });
}

// ---- Opening -----------------------------------------------------------------

/** Opens a tab (main places it: after its opener and the opener's earlier tabs). Returns its id. */
export function addTab(newUrl: string, opts: { background?: boolean; openerId?: string } = {}) {
  const isLoadableUrl = !isInternalUrl(newUrl);
  const id = crypto.randomUUID();
  window.api?.tabs.create({ id, url: newUrl, background: opts.background, openerId: opts.openerId });

  if (!opts.background) {
    guardAddressForNewTab(id, isLoadableUrl ? newUrl : "");
    if (isLoadableUrl) {
      setAddressBarValue(newUrl);
      (document.activeElement as HTMLElement | null)?.blur?.();
    } else {
      setAddressBarValue("");
      if (isNewTabUrl(newUrl)) window.requestAnimationFrame(() => focusAddressBar(true));
    }
  }
  return id;
}

/** Activates an existing tab whose URL matches, or opens `url` in a new one. */
export function openSingletonTab(url: string, matches: (tabUrl: string) => boolean) {
  const existing = getTabs().find((t) => matches(t.url) && !isClosing(t.id));
  if (existing) {
    activateTab(existing.id);
    if (existing.url !== url) updateTabUrl(existing.id, url);
  } else {
    addTab(url);
  }
}

export function reopenClosedTab() {
  const restoredId = window.api?.tabs.reopenClosed();
  if (restoredId) focusTabContent(restoredId);
}

// ---- Closing -----------------------------------------------------------------

export function closeTab(targetId: string, opts: { viaMouse?: boolean } = {}) {
  if (isClosing(targetId)) return;
  const live = getLiveTabs();
  const index = live.findIndex((t) => t.id === targetId);
  if (index === -1) return;
  const closing = live[index];

  // Never leave an empty window: the last tab turns back into a New Tab (main does
  // that), and closing a lone New Tab does nothing.
  if (live.length === 1) {
    if (isNewTabUrl(closing.url)) return;
    disposeDevTools(targetId);
    window.api?.tabs.close(targetId);
    setAddressBarValue("");
    window.requestAnimationFrame(() => focusAddressBar(true));
    return;
  }

  if (opts.viaMouse) useTabsStore.setState((s) => ({ frozenTabWidth: s.frozenTabWidth ?? s.tabWidth }));
  disposeDevTools(targetId);
  markTabClosing(targetId);

  // Main activates the same neighbour (right, else left).
  if (closing.isActive) focusTabContent((live[index + 1] ?? live[index - 1]).id);
  window.api?.tabs.close(targetId);
}

export function closeOtherTabs(keepId: string, onlyToRight = false) {
  const live = getLiveTabs();
  const keepIndex = live.findIndex((t) => t.id === keepId);
  const doomed = live.filter((t, i) => t.id !== keepId && (!onlyToRight || i > keepIndex));
  if (doomed.length === 0) return;
  doomed.forEach((t) => disposeDevTools(t.id));
  window.api?.tabs.closeOthers(keepId, onlyToRight);
  focusTabContent(keepId);
}

// ---- Groups ------------------------------------------------------------------

export const GROUP_COLORS: { id: TabGroupColor; label: string; hex: string }[] = [
  { id: "grey", label: "Grey", hex: "#9aa0a6" },
  { id: "blue", label: "Blue", hex: "#8ab4f8" },
  { id: "red", label: "Red", hex: "#f28b82" },
  { id: "yellow", label: "Yellow", hex: "#fdd663" },
  { id: "green", label: "Green", hex: "#81c995" },
  { id: "pink", label: "Pink", hex: "#ff8bcb" },
  { id: "purple", label: "Purple", hex: "#c58af9" },
  { id: "cyan", label: "Cyan", hex: "#78d9ec" },
];

export const groupColorHex = (color: TabGroupColor) => GROUP_COLORS.find((c) => c.id === color)?.hex ?? GROUP_COLORS[0].hex;
export const groupLabel = (group: TabGroup) => group.name || "Unnamed group";

/** Puts tabs into a new group and opens its name box. */
export function createGroupFromTabs(tabIds: string[]) {
  const id = crypto.randomUUID();
  useTabsStore.setState({ renamingGroupId: id });
  window.api?.tabs.groupCreate(tabIds, id);
}

export function renameGroup(groupId: string) {
  useTabsStore.setState({ renamingGroupId: groupId });
}

export function toggleGroupCollapsed(group: TabGroup) {
  window.api?.tabs.groupUpdate(group.id, { collapsed: !group.collapsed });
}

export function closeGroup(groupId: string) {
  const members = getLiveTabs().filter((t) => t.groupId === groupId);
  if (members.length === 0) return;
  members.forEach((t) => disposeDevTools(t.id));
  window.api?.tabs.groupClose(groupId);
  window.setTimeout(() => {
    const active = getActiveTab();
    if (active) focusTabContent(active.id);
  }, 60);
}

export function addTabToNewGroup(tabId: string) {
  createGroupFromTabs([tabId]);
}

/** A new tab at the end of a group (and its group expanded). */
export function newTabInGroup(group: TabGroup) {
  if (group.collapsed) window.api?.tabs.groupUpdate(group.id, { collapsed: false });
  const id = crypto.randomUUID();
  window.api?.tabs.groupNewTab(group.id, id);
  guardAddressForNewTab(id, "");
  setAddressBarValue("");
  window.requestAnimationFrame(() => focusAddressBar(true));
}

export const otherGroups = (tab: { groupId?: string }) => getGroups().filter((g) => g.id !== tab.groupId);

export function toggleTabMuted(tabId: string) {
  window.api?.tabs.toggleMuted(tabId);
}

// ---- Navigating ----------------------------------------------------------------

/** Loads `url` in a tab (adding a history entry); the address bar follows only if it's the active tab. */
export function navigateTabToUrl(targetTabId: string, url: string, focusPage = false) {
  if (getTabs().find((tab) => tab.id === targetTabId)?.isActive) setAddressBarValue(isNewTabUrl(url) ? "" : url);
  window.api?.tabs.navigate(targetTabId, url, focusPage);
}

export function navigateActiveTabToUrl(url: string, focusPage = false) {
  const targetTabId = getActiveTab()?.id;
  if (!targetTabId) return;
  navigateTabToUrl(targetTabId, url, focusPage);
}

/** An internal page moved to another URL of its own (e.g. a chat got its id): no reload. */
export function updateTabUrl(tabId: string, newUrl: string) {
  window.api?.tabs.commitUrl(tabId, newUrl);
  const activeTab = getActiveTab();
  if (activeTab && activeTab.id === tabId) {
    if (!omniboxEditing.focused) {
      setAddressBarValue(isNewTabUrl(newUrl) ? "" : newUrl);
    }
  }
}

export function setTabTitle(tabId: string, title: string) {
  const nextTitle = title.trim();
  if (nextTitle) window.api?.tabs.setTitle(tabId, nextTitle);
}

export function reloadActiveTab(ignoreCache = false) {
  const activeTab = getActiveTab();
  // Main reloads a failed load by loading its URL again (it never committed).
  if (activeTab && !isInternalUrl(activeTab.url)) window.api?.tabs.reload(activeTab.id, ignoreCache);
}

export function stopActiveTab() {
  const activeTab = getActiveTab();
  if (activeTab) window.api?.tabs.stop(activeTab.id);
}

export function goBack() {
  const activeTab = getActiveTab();
  if (activeTab && activeTab.historyIndex > 0) window.api?.tabs.back(activeTab.id);
}

export function goForward() {
  const activeTab = getActiveTab();
  if (activeTab && activeTab.historyIndex < activeTab.history.length - 1) window.api?.tabs.forward(activeTab.id);
}

// ---- Zoom ------------------------------------------------------------------------
// Chrome-style: Ctrl +/-/0 step through presets on the page's real (layout) zoom; a bubble
// under the omnibox shows the level and offers −/+/Reset.

export function changeActiveZoom(direction: 1 | -1 | 0, opts: { pinned?: boolean } = {}) {
  const tab = getActiveTab();
  if (!tab || isInternalUrl(tab.url)) return;
  // Main steps the page's layout zoom (and Reset also undoes a pinch zoom).
  window.api?.tabs.zoom(tab.id, direction);
  showZoomBubble(opts.pinned);
}

// ---- Docked DevTools ---------------------------------------------------------------

export function openDevToolsForTab(tabId: string, inspectAt?: { x: number; y: number }) {
  const tab = getTabs().find((t) => t.id === tabId);
  if (!tab || isInternalUrl(tab.url)) return;
  requestDevTools(tabId, inspectAt);
}

export function closeDevToolsForTab(tabId: string) {
  window.api?.tabs.closeDevTools(tabId);
  markDevToolsClosed(tabId, true);
  focusTabContent(tabId);
}

export function toggleDevToolsForTab(tabId: string) {
  if (isDevToolsOpen(tabId)) closeDevToolsForTab(tabId);
  else openDevToolsForTab(tabId);
}

// ---- Find in page ------------------------------------------------------------------

let findInput: HTMLInputElement | null = null;
/** The find bar's <input> (FindBar registers it). */
export function registerFindInput(el: HTMLInputElement | null) {
  findInput = el;
}

export function openFindBar() {
  const activeTab = getActiveTab();
  if (!activeTab || isInternalUrl(activeTab.url)) return;
  useChromeStore.setState({ showFindBar: true });
  window.requestAnimationFrame(() => {
    focusUiElement(findInput);
    findInput?.select();
  });
}

export function closeFindBar() {
  const activeTab = getActiveTab();
  if (activeTab) window.api?.tabs.stopFind(activeTab.id);
  useChromeStore.setState({ showFindBar: false, findQuery: "", findMatches: null });
}

export function performFind(query: string, forward: boolean, findNext: boolean) {
  const activeTab = getActiveTab();
  if (!activeTab || isInternalUrl(activeTab.url)) return;
  if (!query) useChromeStore.setState({ findMatches: null });
  window.api?.tabs.find(activeTab.id, query, forward, findNext);
}

// ---- Site information popover ---------------------------------------------------------

export function openSiteInfo() {
  const activeTab = getActiveTab();
  if (!activeTab || isInternalUrl(activeTab.url)) return;
  const set = useChromeStore.setState;
  set({ siteInfo: { cookies: null, confirmClear: false, shields: null } });
  window.api?.countCookiesForUrl(activeTab.url)
    .then((count) => set((s) => (s.siteInfo ? { siteInfo: { ...s.siteInfo, cookies: count } } : s)))
    .catch(() => {});
  const wcId = getWebContentsIdForTab(activeTab.id);
  if (wcId !== null) {
    window.api?.getShieldsTabState(wcId)
      .then((shields) => set((s) => (s.siteInfo ? { siteInfo: { ...s.siteInfo, shields } } : s)))
      .catch(() => {});
  }
}

export function closeSiteInfo() {
  useChromeStore.setState({ siteInfo: null });
}

export async function toggleShieldsForActiveSite() {
  const shields = useChromeStore.getState().siteInfo?.shields;
  if (!shields?.site) return;
  await window.api?.setShieldsForSite(shields.site, !shields.shieldsUp);
  closeSiteInfo();
  reloadActiveTab();
}

/** First click asks for confirmation; the second deletes the site's data and reloads. */
export async function clearActiveSiteData() {
  const activeTab = getActiveTab();
  if (!activeTab) return;
  const { siteInfo } = useChromeStore.getState();
  if (!siteInfo?.confirmClear) {
    useChromeStore.setState((s) => (s.siteInfo ? { siteInfo: { ...s.siteInfo, confirmClear: true } } : s));
    return;
  }
  const host = hostnameOf(activeTab.url);
  if (!host) return;
  try {
    await window.api?.clearSiteData(siteOf(host));
  } finally {
    closeSiteInfo();
    reloadActiveTab();
  }
}

/** Escape: menus, popovers and suggestions close. */
export function dismissTransientUi() {
  useChromeStore.setState({ contextMenu: null, zoomBubble: null, appMenuOpen: false, siteInfo: null });
  useOmniboxStore.setState({ suggestions: [] });
}
