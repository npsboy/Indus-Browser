import { create } from "zustand";
import type { ContextMenuState } from "../components/ContextMenu";
import { tabDisplayTitle } from "../lib/internalUrls";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { getActiveTab, useTabsStore } from "./tabsStore";

// The window's own UI around the pages: menus and popovers, the find bar, the zoom bubble,
// the link-hover bubble, download toasts, the window frame, and the sidebar's size.

export type SiteInfoState = { cookies: number | null; confirmClear: boolean; shields: ShieldsTabState | null };
export type DownloadEntry = { id: string; filename: string; percent: number | null; done: boolean; success?: boolean; path?: string };

type ChromeStore = {
  contextMenu: ContextMenuState | null;
  /** The "Translate selection" popup: anchor point, the source text, target language and the tab's page URL. */
  translatePopup: { x: number; y: number; text: string; target: string; tabId: string; pageUrl: string } | null;
  appMenuOpen: boolean;
  /** The site information popover (the address bar's tune / "Not secure" button). */
  siteInfo: SiteInfoState | null;
  /**
   * Chrome-style zoom bubble under the omnibox. Pinned (opened from the address bar chip)
   * stays until dismissed; otherwise it hides itself a moment after the last change.
   */
  zoomBubble: { pinned: boolean; seq: number } | null;
  /** Chrome's link-hover status bubble (the active page's hovered link). */
  hoverUrl: string;
  showMouseCoords: boolean;
  mousePos: { x: number; y: number };
  showFindBar: boolean;
  findQuery: string;
  findMatches: { activeMatch: number; matches: number } | null;
  downloads: DownloadEntry[];
  isMaximized: boolean;
  /** The new tab page fading out before it is swapped for the destination. */
  newTabLeaving: boolean;
  newTabRoutingError: string | null;
  sidebarWidth: number;
  isResizingSidebar: boolean;
};

export const useChromeStore = create<ChromeStore>(() => ({
  contextMenu: null,
  translatePopup: null,
  appMenuOpen: false,
  siteInfo: null,
  zoomBubble: null,
  hoverUrl: "",
  showMouseCoords: false,
  mousePos: { x: 0, y: 0 },
  showFindBar: false,
  findQuery: "",
  findMatches: null,
  downloads: [],
  isMaximized: false,
  newTabLeaving: false,
  newTabRoutingError: null,
  sidebarWidth: 350,
  isResizingSidebar: false,
}));

const set = useChromeStore.setState;

export function showZoomBubble(pinned = false) {
  set((s) => ({ zoomBubble: { pinned: pinned || Boolean(s.zoomBubble?.pinned), seq: (s.zoomBubble?.seq ?? 0) + 1 } }));
}

const offs: Array<(() => void) | undefined> = [];

// The window frame.
window.api?.isWindowMaximized?.().then((isMaximized) => set({ isMaximized })).catch(() => {});
offs.push(window.api?.onWindowMaximized((isMaximized) => set({ isMaximized })));
offs.push(window.api?.onWindowBlur(() => set({ contextMenu: null, translatePopup: null, appMenuOpen: false, siteInfo: null })));

// Download toasts.
offs.push(window.api?.onDownloadStarted((_event: unknown, info: { id: string; filename: string }) => {
  set((s) => ({ downloads: [...s.downloads, { id: info.id, filename: info.filename, percent: 0, done: false }] }));
}));
offs.push(window.api?.onDownloadProgress((_event: unknown, info: { id: string; percent: number | null }) => {
  set((s) => ({ downloads: s.downloads.map((d) => (d.id === info.id ? { ...d, percent: info.percent } : d)) }));
}));
offs.push(window.api?.onDownloadDone((_event: unknown, info: { id: string; success: boolean; path: string }) => {
  set((s) => ({ downloads: s.downloads.map((d) => (d.id === info.id ? { ...d, done: true, success: info.success, path: info.path } : d)) }));
  window.setTimeout(() => {
    set((s) => ({ downloads: s.downloads.filter((d) => d.id !== info.id) }));
  }, 6000);
}));

// The taskbar / Alt+Tab title follows the active tab, like any browser.
function updateDocumentTitle() {
  const activeTab = getActiveTab();
  const appName = IS_INCOGNITO ? "Indus (Incognito)" : "Indus";
  const title = activeTab ? `${tabDisplayTitle(activeTab)} - ${appName}` : appName;
  if (document.title !== title) document.title = title;
}
updateDocumentTitle();

// Switching tabs drops what belonged to the previous page.
let activeTabId = getActiveTab()?.id ?? null;
offs.push(useTabsStore.subscribe((state, prev) => {
  if (state.tabsState === prev.tabsState) return;
  updateDocumentTitle();
  const nextActiveId = getActiveTab()?.id ?? null;
  if (nextActiveId === activeTabId) return;
  activeTabId = nextActiveId;
  set({ hoverUrl: "", zoomBubble: null, siteInfo: null, showFindBar: false });
}));

import.meta.hot?.dispose(() => offs.forEach((off) => off?.()));
