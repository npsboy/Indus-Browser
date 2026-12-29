import { create } from "zustand";
import type { DevToolsRequest } from "../components/DevToolsPanel";
import { isInternalUrl } from "../lib/internalUrls";
import { useTabsStore } from "./tabsStore";

// Docked DevTools, per tab (the frontend itself is a view main owns; see DevToolsPanel).

const DEVTOOLS_WIDTH_STORAGE_KEY = "indus-browser.devtools-width.v1";

type DevToolsStore = {
  requests: Record<string, DevToolsRequest>;
  width: number;
  isResizing: boolean;
};

export const useDevToolsStore = create<DevToolsStore>(() => ({
  requests: {},
  width: (() => {
    try {
      const saved = Number(window.localStorage.getItem(DEVTOOLS_WIDTH_STORAGE_KEY));
      return saved >= 280 ? saved : 460;
    } catch {
      return 460;
    }
  })(),
  isResizing: false,
}));

const set = useDevToolsStore.setState;

export function setDevToolsWidth(width: number) {
  set({ width });
  try {
    window.localStorage.setItem(DEVTOOLS_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage failures.
  }
}

export const isDevToolsOpen = (tabId: string) => Boolean(useDevToolsStore.getState().requests[tabId]?.open);

/** Opens (or re-targets, for Inspect) a tab's DevTools. */
export function requestDevTools(tabId: string, inspectAt?: { x: number; y: number }) {
  set((s) => ({ requests: { ...s.requests, [tabId]: { open: true, seq: (s.requests[tabId]?.seq ?? 0) + 1, inspectAt } } }));
}

/** Its panel hides; `clearInspect` also forgets the element it was asked to inspect. */
export function markDevToolsClosed(tabId: string, clearInspect = false) {
  set((s) => (s.requests[tabId]?.open
    ? { requests: { ...s.requests, [tabId]: { ...s.requests[tabId], open: false, ...(clearInspect ? { inspectAt: undefined } : {}) } } }
    : s));
}

/** Forgets a tab's DevTools (the tab is closing). */
export function disposeDevTools(tabId: string) {
  set((s) => {
    if (!s.requests[tabId]) return s;
    const next = { ...s.requests };
    delete next[tabId];
    return { requests: next };
  });
}

// A tab that leaves the web (e.g. to History) drops its page view, and with
// it the inspected page, so its DevTools host goes too (main closes it).
const off = useTabsStore.subscribe((state, prev) => {
  if (state.tabsState.tabs === prev.tabsState.tabs) return;
  const tabs = state.tabsState.tabs;
  set((s) => {
    const stale = Object.keys(s.requests).filter((id) => {
      const tab = tabs.find((t) => t.id === id);
      return !tab || isInternalUrl(tab.url);
    });
    if (stale.length === 0) return s;
    const next = { ...s.requests };
    stale.forEach((id) => delete next[id]);
    return { requests: next };
  });
});
import.meta.hot?.dispose(off);
