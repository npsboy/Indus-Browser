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

export const isNewTabUrl = (url: string) => url === NEW_TAB_URL;

/** Pages the renderer draws itself; every other URL is loaded in the tab's page view. */
export function isInternalUrl(url: string) {
    return isNewTabUrl(url) || url.startsWith("indus://chat") || url === HISTORY_URL || url.startsWith(COOKIES_URL) || url === SETTINGS_URL;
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
    if (incognito) return [makeTab(makeId(), initialUrl ?? NEW_TAB_URL, true)];
    return [
        { id: "1Kw345fg178", url: "https://example.com", isActive: false, title: "Example", faviconUrl: null, isLoading: false, history: ["https://example.com"], historyIndex: 0 },
        { id: "2witsnghfiw", url: "https://github.com", isActive: true, title: "GitHub", faviconUrl: null, isLoading: false, history: ["https://github.com"], historyIndex: 0 },
    ];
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
