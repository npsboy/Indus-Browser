/**
 * The tab list of one browser window, as plain data and pure functions (no Electron), so the
 * rules can be tested alone. TabManager (tabManager.ts) owns one list per window and applies
 * these; the renderer only displays the result and sends intents (PLAN.md 3.1).
 *
 * A tab's `history` mirrors what the tab has shown, internal pages (New Tab, History, ...)
 * included: those are drawn by the renderer, so Chromium's own history of the page view only
 * knows the web part. Back/forward walk this list and load the entry (as the <webview> did).
 */

export const NEW_TAB_URL = "indus://newtab";
export const HISTORY_URL = "indus://history";
export const COOKIES_URL = "indus://cookies";
export const SETTINGS_URL = "indus://settings";
export const DOWNLOADS_URL = "indus://downloads";
export const BOOKMARKS_URL = "indus://bookmarks";

export const isNewTabUrl = (url: string) => url === NEW_TAB_URL;

/** Pages the renderer draws itself; every other URL is loaded in the tab's page view. */
export function isInternalUrl(url: string) {
    return isNewTabUrl(url) || url.startsWith("indus://chat") || url === HISTORY_URL || url.startsWith(COOKIES_URL) || url === SETTINGS_URL || url.startsWith(`${SETTINGS_URL}#`) || url === DOWNLOADS_URL || url === BOOKMARKS_URL;
}

export type TabData = {
    id: string;
    url: string;
    title?: string;
    isActive: boolean;
    faviconUrl?: string | null;
    isLoading?: boolean;
    history: string[];
    historyIndex: number;
    /** The tab group it belongs to (the tabs of a group are always next to each other). */
    groupId?: string;
};

export const GROUP_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export type TabGroup = {
    id: string;
    name: string;
    color: GroupColor;
    collapsed: boolean;
    /** Set on a group that belongs to an agent conversation (it is shown collapsed down to the agent's tab). */
    sessionId?: string;
};

/** A closed tab and where it stood, for "Reopen closed tab". */
export type ClosedTab = { tab: TabData; index: number };

export const MAX_CLOSED_TABS = 25;

export function guessFaviconUrl(pageUrl: string): string | null {
    try {
        const u = new URL(pageUrl);
        return `https://www.google.com/s2/favicons?sz=64&domain=${u.hostname}`;
    } catch {
        return null;
    }
}

/** A fresh tab showing `url` (an internal page is titled "New Tab" until it says otherwise). */
export function makeTab(id: string, url: string, isActive: boolean): TabData {
    const isPage = !isInternalUrl(url);
    return {
        id,
        url,
        title: isPage ? undefined : "New Tab",
        isActive,
        faviconUrl: isPage ? guessFaviconUrl(url) : null,
        isLoading: isPage,
        history: [url],
        historyIndex: 0,
    };
}

/** A regular window's first-run tabs; an incognito window starts with one (a New Tab, or the link it was opened for). */
export function defaultTabs(incognito: boolean, makeId: () => string, initialUrl?: string): TabData[] {
    return [makeTab(makeId(), initialUrl ?? NEW_TAB_URL, true)];
}

/** Restores a saved tab list, dropping anything malformed. Exactly one tab ends up active. */
export function normalizeTabs(raw: unknown, makeId: () => string): TabData[] | null {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const seen = new Set<string>();
    const tabs = raw.map((tab: any): TabData => {
        const url = typeof tab?.url === "string" && tab.url ? tab.url : NEW_TAB_URL;
        const history: string[] = Array.isArray(tab?.history)
            ? tab.history.filter((entry: unknown): entry is string => typeof entry === "string" && entry.length > 0)
            : [];
        const resolvedHistory = history.length > 0 ? history : [url];
        const historyIndex = typeof tab?.historyIndex === "number"
            ? Math.min(Math.max(0, Math.floor(tab.historyIndex)), resolvedHistory.length - 1)
            : resolvedHistory.length - 1;
        let id = typeof tab?.id === "string" && tab.id ? tab.id : makeId();
        if (seen.has(id)) id = makeId();
        seen.add(id);
        return {
            id,
            url,
            title: typeof tab?.title === "string" ? tab.title : undefined,
            isActive: Boolean(tab?.isActive),
            faviconUrl: isInternalUrl(url) ? null : (typeof tab?.faviconUrl === "string" ? tab.faviconUrl : null),
            // A restored page is loaded again from scratch.
            isLoading: !isInternalUrl(url),
            history: resolvedHistory,
            historyIndex,
            ...(typeof tab?.groupId === "string" && tab.groupId ? { groupId: tab.groupId } : {}),
        };
    });
    const firstActive = tabs.findIndex((t) => t.isActive);
    const active = firstActive === -1 ? tabs.length - 1 : firstActive;
    return tabs.map((t, i) => (t.isActive === (i === active) ? t : { ...t, isActive: i === active }));
}

export type InsertOptions = {
    /** Opens behind the active tab instead of switching to it. */
    background?: boolean;
    /** The tab it was opened from: it lands right after it (and after earlier tabs it opened). */
    openerId?: string;
};

/** Adds `tab` to the list (activating it unless `background`). `openerOf` reports who opened each tab. */
export function insertTab(tabs: TabData[], tab: TabData, opts: InsertOptions, openerOf: (id: string) => string | undefined): TabData[] {
    const added = { ...tab, isActive: !opts.background };
    const base = opts.background ? tabs : tabs.map((t) => (t.isActive ? { ...t, isActive: false } : t));
    const openerIndex = opts.openerId ? base.findIndex((t) => t.id === opts.openerId) : -1;
    if (openerIndex === -1) return [...base, added];
    let insertAt = openerIndex + 1;
    while (insertAt < base.length && openerOf(base[insertAt].id) === opts.openerId) insertAt++;
    return [...base.slice(0, insertAt), added, ...base.slice(insertAt)];
}

/** Makes `id` the active tab. Returns the same array when nothing changes. */
export function activateTab(tabs: TabData[], id: string): TabData[] {
    if (!tabs.some((t) => t.id === id && !t.isActive)) return tabs;
    return tabs.map((t) => (t.isActive === (t.id === id) ? t : { ...t, isActive: t.id === id }));
}

/** Loads `url` in the tab as a new history entry (typed URL, agent navigate, link from the UI). */
export function navigateTab(tab: TabData, url: string): TabData {
    const history = tab.history.length ? tab.history : [tab.url];
    const nextHistory = history.slice(0, Math.max(0, tab.historyIndex + 1));
    if (nextHistory[nextHistory.length - 1] !== url) nextHistory.push(url);
    return {
        ...tab,
        url,
        isLoading: !isInternalUrl(url),
        faviconUrl: isInternalUrl(url) ? null : guessFaviconUrl(url),
        history: nextHistory,
        historyIndex: nextHistory.length - 1,
    };
}

/**
 * Records that the tab now shows `newUrl` (a page's own navigation, or an internal page
 * switching itself). `replace` overwrites the current entry (redirects, location.replace,
 * the commit that follows a typed URL / back / forward) instead of adding one.
 */
export function commitTabUrl(tab: TabData, newUrl: string, replace: boolean): TabData {
    const history = tab.history.length ? tab.history : [tab.url];
    const currentIndex = Math.min(tab.historyIndex, history.length - 1);
    const currentHistoryUrl = history[currentIndex];
    if (currentHistoryUrl === newUrl) {
        if (tab.url === newUrl) return tab;
        return { ...tab, url: newUrl, faviconUrl: currentHistoryUrl === tab.url ? tab.faviconUrl ?? null : null };
    }
    if (replace) {
        const replaced = history.slice();
        replaced[currentIndex] = newUrl;
        return { ...tab, url: newUrl, faviconUrl: isInternalUrl(newUrl) ? null : guessFaviconUrl(newUrl), history: replaced, historyIndex: currentIndex };
    }
    const nextHistory = history.slice(0, Math.max(0, tab.historyIndex + 1));
    nextHistory.push(newUrl);
    return {
        ...tab,
        url: newUrl,
        faviconUrl: isInternalUrl(newUrl) ? null : guessFaviconUrl(newUrl),
        history: nextHistory,
        historyIndex: nextHistory.length - 1,
    };
}

/** One step back (-1) or forward (+1) in the tab's history; null at either end. */
export function stepTabHistory(tab: TabData, delta: -1 | 1): TabData | null {
    const targetIndex = tab.historyIndex + delta;
    if (targetIndex < 0 || targetIndex >= tab.history.length) return null;
    const targetUrl = tab.history[targetIndex];
    return {
        ...tab,
        url: targetUrl,
        historyIndex: targetIndex,
        isLoading: !isInternalUrl(targetUrl),
        faviconUrl: isInternalUrl(targetUrl) ? null : guessFaviconUrl(targetUrl),
    };
}

export type RemoveResult = {
    tabs: TabData[];
    /** For "Reopen closed tab" (a New Tab isn't worth remembering). */
    closed?: ClosedTab;
    /** The tab that became active because the active one closed. */
    activatedId?: string;
};

/**
 * Closes a tab. The neighbour to the right (else left) takes over if it was active. The window
 * is never left empty: the last tab turns back into a New Tab, and closing a lone New Tab does
 * nothing.
 */
export function removeTab(tabs: TabData[], id: string, makeId: () => string): RemoveResult {
    const index = tabs.findIndex((t) => t.id === id);
    if (index === -1) return { tabs };
    const closing = tabs[index];
    const closed = isNewTabUrl(closing.url) ? undefined : { tab: { ...closing, isActive: false, isLoading: false }, index };
    if (tabs.length === 1) {
        if (isNewTabUrl(closing.url)) return { tabs };
        const fresh = makeTab(makeId(), NEW_TAB_URL, true);
        return { tabs: [fresh], closed, activatedId: fresh.id };
    }
    const rest = tabs.filter((t) => t.id !== id);
    if (!closing.isActive) return { tabs: rest, closed };
    const next = tabs[index + 1] ?? tabs[index - 1];
    return { tabs: rest.map((t) => (t.id === next.id ? { ...t, isActive: true } : t)), closed, activatedId: next.id };
}

/** Closes every tab but `keepId` (or only those to its right), which becomes active. Closed tabs come back in reopen order. */
export function removeOtherTabs(tabs: TabData[], keepId: string, onlyToRight: boolean): { tabs: TabData[]; closed: ClosedTab[] } {
    const keepIndex = tabs.findIndex((t) => t.id === keepId);
    if (keepIndex === -1) return { tabs, closed: [] };
    const doomed = tabs.filter((t, i) => t.id !== keepId && (!onlyToRight || i > keepIndex));
    if (doomed.length === 0) return { tabs, closed: [] };
    const doomedIds = new Set(doomed.map((t) => t.id));
    // Reversed so the stack (newest first) restores them left to right.
    const closed = [...doomed].reverse()
        .filter((t) => !isNewTabUrl(t.url))
        .map((t) => ({ tab: { ...t, isActive: false, isLoading: false }, index: tabs.indexOf(t) }));
    const kept = tabs.filter((t) => !doomedIds.has(t.id)).map((t) => (t.isActive === (t.id === keepId) ? t : { ...t, isActive: t.id === keepId }));
    return { tabs: kept, closed };
}

/** Puts newly closed tabs on top of the reopen stack (newest first), keeping it bounded. */
export function pushClosed(stack: ClosedTab[], closed: ClosedTab[]): ClosedTab[] {
    if (closed.length === 0) return stack;
    return [...[...closed].reverse(), ...stack].slice(0, MAX_CLOSED_TABS);
}

/** Brings a closed tab back where it stood, active. */
export function restoreTab(tabs: TabData[], closed: ClosedTab): TabData[] {
    const restored = { ...closed.tab, isActive: true, isLoading: !isInternalUrl(closed.tab.url) };
    const base = tabs.filter((t) => t.id !== restored.id).map((t) => (t.isActive ? { ...t, isActive: false } : t));
    const at = Math.min(closed.index, base.length);
    return [...base.slice(0, at), restored, ...base.slice(at)];
}

/** Reorders the list to `order` (tab ids); ids it doesn't name keep their place at the end. */
export function reorderTabs(tabs: TabData[], order: string[]): TabData[] {
    const position = new Map(order.map((id, i) => [id, i]));
    const sorted = [...tabs].sort((a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity));
    return sorted.every((t, i) => t === tabs[i]) ? tabs : sorted;
}

// ---- Tab groups ---------------------------------------------------------------
// Groups are a separate list; a tab points at its group. Invariant (tidyGroups): the tabs of
// a group are contiguous, every group has a tab, and no tab points at a missing group.

/** Restores a saved group list, dropping anything malformed. */
export function normalizeGroups(raw: unknown): TabGroup[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const groups: TabGroup[] = [];
    for (const g of raw as any[]) {
        if (typeof g?.id !== "string" || !g.id || seen.has(g.id)) continue;
        seen.add(g.id);
        groups.push({
            id: g.id,
            name: typeof g.name === "string" ? g.name : "",
            color: (GROUP_COLORS as readonly string[]).includes(g.color) ? g.color : "grey",
            collapsed: Boolean(g.collapsed),
            ...(typeof g.sessionId === "string" && g.sessionId ? { sessionId: g.sessionId } : {}),
        });
    }
    return groups;
}

/**
 * Repairs the group invariant: unknown group ids are dropped, empty groups disappear and a
 * group's tabs are gathered next to its first tab. Returns the same arrays when all is well.
 */
export function tidyGroups(tabs: TabData[], groups: TabGroup[]): { tabs: TabData[]; groups: TabGroup[] } {
    const known = new Set(groups.map((g) => g.id));
    let next = tabs.some((t) => t.groupId && !known.has(t.groupId))
        ? tabs.map((t) => (t.groupId && !known.has(t.groupId) ? withoutGroup(t) : t))
        : tabs;
    const used = new Set(next.filter((t) => t.groupId).map((t) => t.groupId as string));
    const keptGroups = groups.every((g) => used.has(g.id)) ? groups : groups.filter((g) => used.has(g.id));

    const order: TabData[] = [];
    const placed = new Set<string>();
    for (const t of next) {
        if (placed.has(t.id)) continue;
        if (!t.groupId) {
            order.push(t);
            placed.add(t.id);
            continue;
        }
        for (const member of next) {
            if (member.groupId === t.groupId) {
                order.push(member);
                placed.add(member.id);
            }
        }
    }
    if (order.some((t, i) => t !== next[i])) next = order;
    return { tabs: next, groups: keptGroups };
}

function withoutGroup(tab: TabData): TabData {
    const { groupId: _gone, ...rest } = tab;
    return rest;
}

/** Whether the strip shows the tab: not hidden by a collapsed group (the active tab and an agent group's agent tab stay). */
export function isTabHidden(tab: TabData, groups: TabGroup[], agentTabs: ReadonlyMap<string, string>): boolean {
    if (!tab.groupId || tab.isActive) return false;
    const group = groups.find((g) => g.id === tab.groupId);
    if (!group || !group.collapsed) return false;
    return !(group.sessionId && agentTabs.get(group.sessionId) === tab.id);
}

/** Puts `moving` right before `beforeId` (a tab id; null = the end) in `tabs`. */
function placeBefore(tabs: TabData[], moving: TabData[], beforeId: string | null): TabData[] {
    const ids = new Set(moving.map((t) => t.id));
    const rest = tabs.filter((t) => !ids.has(t.id));
    const at = beforeId ? rest.findIndex((t) => t.id === beforeId) : -1;
    return at === -1 ? [...rest, ...moving] : [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

/** Gathers `tabIds` into a new group (placed where the first of them stands). */
export function groupTabs(tabs: TabData[], groups: TabGroup[], tabIds: string[], group: TabGroup): { tabs: TabData[]; groups: TabGroup[] } {
    const members = tabs.filter((t) => tabIds.includes(t.id));
    if (members.length === 0) return { tabs, groups };
    const first = members[0];
    const regrouped = members.map((t) => ({ ...t, groupId: group.id }));
    const rest = tabs.filter((t) => !tabIds.includes(t.id));
    const at = tabs.slice(0, tabs.indexOf(first)).filter((t) => !tabIds.includes(t.id)).length;
    const next = [...rest.slice(0, at), ...regrouped, ...rest.slice(at)];
    return tidyGroups(next, [...groups, group]);
}

/**
 * Moves a tab into a group: to the end of the group's tabs, or to position `index` among them
 * (0 = first). A tab already in the group is moved within it.
 */
export function addTabToGroup(tabs: TabData[], groups: TabGroup[], tabId: string, groupId: string, index?: number): { tabs: TabData[]; groups: TabGroup[] } {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab || !groups.some((g) => g.id === groupId)) return { tabs, groups };
    if (tab.groupId === groupId && index === undefined) return { tabs, groups };
    const others = tabs.filter((t) => t.groupId === groupId && t.id !== tabId);
    const moved = { ...tab, groupId };
    const rest = tabs.filter((t) => t.id !== tabId);
    let at = rest.length;
    if (others.length > 0) {
        const before = index !== undefined && index < others.length ? others[Math.max(0, index)] : undefined;
        at = before ? rest.findIndex((t) => t.id === before.id) : rest.findIndex((t) => t.id === others[others.length - 1].id) + 1;
    }
    return tidyGroups([...rest.slice(0, at), moved, ...rest.slice(at)], groups);
}

/** Takes a tab out of its group; it lands right after the group's last tab. */
export function removeTabFromGroup(tabs: TabData[], groups: TabGroup[], tabId: string): { tabs: TabData[]; groups: TabGroup[] } {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab?.groupId) return { tabs, groups };
    const groupId = tab.groupId;
    const rest = tabs.filter((t) => t.id !== tabId);
    const lastIndex = rest.map((t) => t.groupId).lastIndexOf(groupId);
    const at = lastIndex === -1 ? tabs.indexOf(tab) : lastIndex + 1;
    return tidyGroups([...rest.slice(0, at), withoutGroup(tab), ...rest.slice(at)], groups);
}

/** Dissolves a group; its tabs stay where they are. */
export function ungroup(tabs: TabData[], groups: TabGroup[], groupId: string): { tabs: TabData[]; groups: TabGroup[] } {
    return tidyGroups(tabs.map((t) => (t.groupId === groupId ? withoutGroup(t) : t)), groups.filter((g) => g.id !== groupId));
}

/** Moves a whole group before the tab `beforeId` (a tab of another group snaps to that group's start); null = the end. */
export function moveGroup(tabs: TabData[], groupId: string, beforeId: string | null): TabData[] {
    const members = tabs.filter((t) => t.groupId === groupId);
    if (members.length === 0) return tabs;
    const target = beforeId ? tabs.find((t) => t.id === beforeId) : undefined;
    if (target?.groupId === groupId) return tabs;
    const anchor = target?.groupId ? (tabs.find((t) => t.groupId === target.groupId) as TabData).id : target?.id ?? null;
    const next = placeBefore(tabs, members, anchor);
    return next.every((t, i) => t === tabs[i]) ? tabs : next;
}

/**
 * After a drag reordered the strip (`reorderTabs`), decides the dragged tab's group the way
 * Chrome does: dropped between two tabs of one group it joins it; dropped beside its own
 * group it stays in it; anywhere else it leaves its group.
 */
export function regroupMoved(tabs: TabData[], movedId: string): TabData[] {
    const i = tabs.findIndex((t) => t.id === movedId);
    if (i === -1) return tabs;
    const moved = tabs[i];
    const prev = tabs[i - 1]?.groupId;
    const next = tabs[i + 1]?.groupId;
    let groupId: string | undefined;
    if (prev && prev === next) groupId = prev;
    else if (moved.groupId && (prev === moved.groupId || next === moved.groupId)) groupId = moved.groupId;
    if (groupId === moved.groupId) return tabs;
    return tabs.map((t) => (t.id === movedId ? (groupId ? { ...t, groupId } : withoutGroup(t)) : t));
}

/**
 * The tab a conversation's agent works in: the one it used before (if still open and not taken
 * by another running agent), else the active tab when it shows a web page or a New Tab, else a
 * new tab has to be opened (null).
 */
export function pickAgentTab(tabs: TabData[], previousId: string | undefined, busy: Set<string>): string | null {
    if (previousId && tabs.some((t) => t.id === previousId) && !busy.has(previousId)) return previousId;
    const active = tabs.find((t) => t.isActive);
    if (active && !busy.has(active.id) && (isNewTabUrl(active.url) || !isInternalUrl(active.url))) return active.id;
    return null;
}

export type Rect = { x: number; y: number; width: number; height: number };

/**
 * Where each page view goes. Every view stays attached with the same in-window bounds (the
 * page area): a view that is detached or placed outside the window stops taking native input
 * (Spike 1), and the agent drives background tabs. Only the active tab's view is shown, and not
 * while it shows an error page (the renderer draws that).
 */
export function layoutPageViews(tabs: TabData[], viewTabIds: string[], pageArea: Rect, hiddenTabIds: Set<string>): { tabId: string; bounds: Rect; visible: boolean }[] {
    const bounds = {
        x: Math.round(pageArea.x),
        y: Math.round(pageArea.y),
        width: Math.max(1, Math.round(pageArea.width)),
        height: Math.max(1, Math.round(pageArea.height)),
    };
    const active = tabs.find((t) => t.isActive);
    return viewTabIds.map((tabId) => ({
        tabId,
        bounds,
        visible: !!active && active.id === tabId && !isInternalUrl(active.url) && !hiddenTabIds.has(tabId),
    }));
}
