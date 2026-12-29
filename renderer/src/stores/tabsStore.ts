import { create } from "zustand";
import { IS_INCOGNITO } from "../lib/windowConfig";

// Main owns the tabs (src/tabManager.ts, PLAN.md 3.1). This store is the window's copy of
// main's state, plus what only the tab strip needs (tabs animating in and out, the drag).
// Changes are asked of main (window.api.tabs) and come back as `tabs:state`.

/** What the UI renders is main's TabSnapshot. */
export type Tab = TabSnapshot;

export const TAB_CLOSE_ANIMATION_MS = 150;
export const TAB_GAP = 6;

const TAB_STATE_STORAGE_KEY = "indus-browser.tabs.v1";
const EMPTY_TABS_STATE: TabsState = { tabs: [], closedCount: 0, agentTabs: {} };

// Before tabs moved to main, regular windows kept them in localStorage (incognito in
// sessionStorage). Handed to main once, which uses it only if it has nothing saved yet.
function readLegacyTabs(): unknown {
  try {
    const raw = (IS_INCOGNITO ? window.sessionStorage : window.localStorage).getItem(TAB_STATE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

type TabsStore = {
  /** Main's tab state; the first copy is fetched synchronously so the first render already has the tabs. */
  tabsState: TabsState;
  /**
   * Tabs being closed. Main drops a closed tab at once; while it animates out it's "closing"
   * and ignored by every lookup, so a double click / double Ctrl+W can never take out a
   * second tab by accident.
   */
  closingIds: Set<string>;
  /** New tabs slide in, wherever they came from (the UI, a page, an agent). */
  enteringIds: Set<string>;
  /** Each tab's width in the strip, from the window width and the tab count. */
  tabWidth: number;
  /**
   * Chrome keeps tab widths frozen while you close tabs with the mouse, so the next tab's
   * close button slides under the cursor; they relax on mouse-leave.
   */
  frozenTabWidth: number | null;
  /** The tab being dragged to a new place, and how far it is from its slot. */
  dragging: { id: string; dx: number } | null;
};

export const useTabsStore = create<TabsStore>(() => ({
  tabsState: window.api?.tabs.init(readLegacyTabs()) ?? EMPTY_TABS_STATE,
  closingIds: new Set(),
  enteringIds: new Set(),
  tabWidth: 240,
  frozenTabWidth: null,
  dragging: null,
}));

// ---- Reads for event handlers (always current: the store updates as soon as main's state arrives)

export const getTabs = () => useTabsStore.getState().tabsState.tabs;
export const isClosing = (tabId: string) => useTabsStore.getState().closingIds.has(tabId);
/** The tabs that aren't animating out. */
export const getLiveTabs = () => getTabs().filter((t) => !isClosing(t.id));
export const getActiveTab = () => getTabs().find((t) => t.isActive);
/** Which tab each conversation's agent works in (sessionId -> tabId); main picks and tracks it (TabManager.claimAgentTab). */
export const getAgentTabs = () => useTabsStore.getState().tabsState.agentTabs;

export function getWebContentsIdForTab(tabId: string): number | null {
  return getTabs().find((t) => t.id === tabId)?.webContentsId ?? null;
}

// ---- Strip state

function markTabEntering(tabId: string) {
  useTabsStore.setState((s) => ({ enteringIds: new Set(s.enteringIds).add(tabId) }));
  window.setTimeout(() => {
    useTabsStore.setState((s) => {
      const next = new Set(s.enteringIds);
      next.delete(tabId);
      return { enteringIds: next };
    });
  }, 260);
}

/** Marks a tab as closing for the length of its close animation. */
export function markTabClosing(tabId: string) {
  useTabsStore.setState((s) => ({ closingIds: new Set(s.closingIds).add(tabId) }));
  window.setTimeout(() => {
    useTabsStore.setState((s) => {
      const next = new Set(s.closingIds);
      next.delete(tabId);
      return { closingIds: next };
    });
  }, TAB_CLOSE_ANIMATION_MS);
}

/** Shows a new tab order at once (a drag); main's copy follows. */
export function showTabOrder(order: string[]) {
  const position = new Map(order.map((id, i) => [id, i]));
  useTabsStore.setState((s) => ({
    tabsState: {
      ...s.tabsState,
      tabs: [...s.tabsState.tabs].sort((a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity)),
    },
  }));
}

const offState = window.api?.tabs.onState((next) => {
  const known = new Set(getTabs().map((t) => t.id));
  next.tabs.forEach((t) => {
    if (!known.has(t.id)) markTabEntering(t.id);
  });
  useTabsStore.setState({ tabsState: next });
});
import.meta.hot?.dispose(() => offState?.());
