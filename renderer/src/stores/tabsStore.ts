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
const EMPTY_TABS_STATE: TabsState = { tabs: [], closedCount: 0, agentTabs: {}, groups: [] };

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
  dragging: { id: string } | null;
  /**
   * What a drag in progress shows: the strip order (and the dragged tab's group) are kept
   * here, not sent to main until the drop, and survive main's state updates meanwhile.
   */
  dragView: { order: string[]; group: { tabId: string; groupId: string | null } | null; dropped: boolean } | null;
  /** The vertical list of a group's tabs shown while a tab hovers over the group, and where the tab would land in it. */
  dropList: { groupId: string; index: number } | null;
  /** Tabs / groups that just changed group, for a short highlight. */
  flashTabs: Set<string>;
  flashGroups: Set<string>;
  /** The group whose name is being typed in its chip (just created, or "Rename"). */
  renamingGroupId: string | null;
};

export const useTabsStore = create<TabsStore>(() => ({
  tabsState: window.api?.tabs.init(readLegacyTabs()) ?? EMPTY_TABS_STATE,
  closingIds: new Set(),
  enteringIds: new Set(),
  tabWidth: 240,
  frozenTabWidth: null,
  dragging: null,
  dragView: null,
  dropList: null,
  flashTabs: new Set(),
  flashGroups: new Set(),
  renamingGroupId: null,
}));

// ---- Reads for event handlers (always current: the store updates as soon as main's state arrives)

export const getTabs = () => useTabsStore.getState().tabsState.tabs;
export const isClosing = (tabId: string) => useTabsStore.getState().closingIds.has(tabId);
/** The tabs that aren't animating out. */
export const getLiveTabs = () => getTabs().filter((t) => !isClosing(t.id));
export const getActiveTab = () => getTabs().find((t) => t.isActive);
/** Which tab each conversation's agent works in (sessionId -> tabId); main picks and tracks it (TabManager.claimAgentTab). */
export const getAgentTabs = () => useTabsStore.getState().tabsState.agentTabs;
export const getGroups = () => useTabsStore.getState().tabsState.groups;
export const getGroup = (groupId: string | undefined) => (groupId ? getGroups().find((g) => g.id === groupId) : undefined);
/** The conversation's agent group, if it has one. */
export const getAgentGroup = (sessionId: string) => getGroups().find((g) => g.sessionId === sessionId);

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

/** `state` as a drag in progress shows it (its order, and the dragged tab's group). */
function withDragView(state: TabsState, view: NonNullable<TabsStore["dragView"]>): TabsState {
  const position = new Map(view.order.map((id, i) => [id, i]));
  const tabs = [...state.tabs]
    .sort((a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity))
    .map((t) => {
      if (!view.group || view.group.tabId !== t.id || (t.groupId ?? null) === view.group.groupId) return t;
      const { groupId: _old, ...rest } = t;
      return view.group.groupId ? { ...rest, groupId: view.group.groupId } : rest;
    });
  return { ...state, tabs };
}

/** Shows a drag's order (and the dragged tab's group) at once; main only hears of it at the drop. */
export function showDragView(order: string[], group: { tabId: string; groupId: string | null } | null) {
  const view = { order, group, dropped: false };
  useTabsStore.setState((s) => ({ dragView: view, tabsState: withDragView(s.tabsState, view) }));
}

let dragViewTimer: number | undefined;

/** The drag ended and its result was sent to main: keep showing it until main's state has it. */
export function finishDragView() {
  useTabsStore.setState((s) => (s.dragView ? { dragView: { ...s.dragView, dropped: true } } : {}));
  window.clearTimeout(dragViewTimer);
  dragViewTimer = window.setTimeout(() => useTabsStore.setState({ dragView: null }), 400);
}

/** Highlights a tab (and its group's chip) that just joined or left a group. */
export function flashTab(tabId: string, groupId: string | undefined) {
  useTabsStore.setState((s) => ({
    flashTabs: new Set(s.flashTabs).add(tabId),
    flashGroups: groupId ? new Set(s.flashGroups).add(groupId) : s.flashGroups,
  }));
  window.setTimeout(() => {
    useTabsStore.setState((s) => {
      const tabs = new Set(s.flashTabs);
      tabs.delete(tabId);
      const groups = new Set(s.flashGroups);
      if (groupId) groups.delete(groupId);
      return { flashTabs: tabs, flashGroups: groups };
    });
  }, 900);
}

const offState = window.api?.tabs.onState((incoming) => {
  const before = new Map(getTabs().map((t) => [t.id, t.groupId]));
  incoming.tabs.forEach((t) => {
    if (!before.has(t.id)) markTabEntering(t.id);
    else if (before.get(t.id) !== t.groupId && !useTabsStore.getState().dragView) flashTab(t.id, t.groupId);
  });
  const view = useTabsStore.getState().dragView;
  if (view?.dropped) {
    // main has the result of the drop: show its state from here on.
    window.clearTimeout(dragViewTimer);
    useTabsStore.setState({ dragView: null, tabsState: incoming });
  } else {
    useTabsStore.setState({ tabsState: view ? withDragView(incoming, view) : incoming });
  }
});
import.meta.hot?.dispose(() => offState?.());
