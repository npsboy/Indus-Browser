/**
 * TabManager (PLAN.md 3.1): main owns each window's tabs. Every web page is a WebContentsView
 * of the window; the renderer (the browser UI) only displays the tab list it is sent
 * (`tabs:state`) and sends intents (new, close, activate, navigate, back, ...) plus the
 * rectangle the page area takes up. Pages the renderer draws itself (New Tab, History, ...)
 * have no view: the page views are simply hidden while one is shown.
 *
 * Also here: DevTools hosts (a view per inspected tab, docked beside the page) and popup
 * overlays (transparent views above the pages that host the UI's popups, see overlay.tsx in
 * the renderer). And the agent's tab bridge (AgentTabBridge in agent/agent.ts), served
 * straight from this state.
 *
 * Rules learned in the spikes (PLAN.md 3.1):
 * - Background views stay attached with in-window bounds (stacked, hidden). A detached or
 *   off-window view drops native input, and agents drive background tabs.
 * - Views don't resize with the window: re-layout on resize.
 * - Overlays must be the topmost children: re-raised whenever a view is added.
 * - Any navigation in any view steals keyboard focus: see the focus guard below.
 */

import { dialog, WebContentsView, type BrowserWindow } from "electron";
import { promises as fsp, readFileSync } from "fs";
import path from "path";
import type { AgentTabBridge, AgentTabInfo, AgentTabSurface } from "./agent/agent";
import { registerView, tabIdOfView } from "./pageRegistry";
import {
    activateTab, addTabToGroup, commitTabUrl, defaultTabs, GROUP_COLORS, groupTabs, insertTab, isInternalUrl, isNewTabUrl, isTabHidden,
    layoutPageViews, makeTab, moveGroup, navigateTab, NEW_TAB_URL, normalizeGroups, normalizeTabs, pickAgentTab, pushClosed,
    regroupMoved, removeOtherTabs, removeTab, removeTabFromGroup, reorderTabs, restoreTab, stepTabHistory, tidyGroups, ungroup,
    type ClosedTab, type GroupColor, type InsertOptions, type Rect, type TabData, type TabGroup,
} from "./tabModel";

// Chrome's zoom presets.
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

export function nextZoomStep(current: number, direction: 1 | -1) {
    if (direction === 1) return ZOOM_STEPS.find((z) => z > current + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
    return [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001) ?? ZOOM_STEPS[0];
}

export type TabError = { kind: "load"; code: number; description: string; url: string } | { kind: "crash" };

/** What the renderer is told about each tab. */
export type TabSnapshot = TabData & {
    webContentsId: number | null;
    zoom: number;
    audible: boolean;
    muted: boolean;
    error?: TabError;
    /** Folded away by a collapsed group (the strip doesn't draw it). */
    hidden: boolean;
};

export type TabsState = {
    tabs: TabSnapshot[];
    /** Size of the "Reopen closed tab" stack. */
    closedCount: number;
    /** Which tab each conversation's agent works in (sessionId -> tabId). */
    agentTabs: Record<string, string>;
    /** Tab groups, in strip order of their first tab. */
    groups: TabGroup[];
};

/** One-off things that happened in a page, for the renderer (`tabs:event`). */
export type TabEvent =
    | { type: "visit"; tabId: string; url: string }
    | { type: "title"; tabId: string; url: string; title: string }
    | { type: "context-menu"; tabId: string; params: PageContextMenuParams }
    | { type: "hover-url"; tabId: string; url: string }
    | { type: "found"; tabId: string; activeMatch: number; matches: number }
    | { type: "zoom-bubble"; tabId: string }
    | { type: "devtools-closed"; tabId: string }
    | { type: "mouse"; tabId: string; x: number; y: number }
    /** A page took keyboard focus (the UI drops its own focused element, as when a <webview> was clicked). */
    | { type: "page-focus"; tabId: string };

/** The parts of Electron's ContextMenuParams the UI's menu uses. x/y are page (view) coordinates. */
export type PageContextMenuParams = {
    x: number;
    y: number;
    /** Where the page view sits in the window, to place the menu. */
    viewX: number;
    viewY: number;
    linkURL: string;
    srcURL: string;
    mediaType: string;
    selectionText: string;
    isEditable: boolean;
    dictionarySuggestions: string[];
    editFlags: Electron.EditFlags;
};

export type PageCommand = "copy" | "cut" | "paste" | "undo" | "redo" | "selectAll" | "print" | "replaceMisspelling" | "copyImageAt" | "downloadURL" | "savePage";

export type WindowKind = { incognito: boolean; partition: string; initialUrl?: string };

export type TabManagerOptions = {
    win: BrowserWindow;
    kind: WindowKind;
    /** Preload every page gets (guestPreload.js). */
    guestPreload: string;
    /** Extra command-line switches for page renderers (the agent hooks key, agent/hooksKey.ts). */
    pageArguments: string[];
    /** Shields, location mask, shortcuts: whatever every page webContents needs. */
    setUpPage(contents: Electron.WebContents): void;
    /** Shortcuts for the DevTools hosts and overlays. */
    setUpAuxiliary(contents: Electron.WebContents): void;
    /** Whether a conversation's agent is running (its tab is then not free for others). */
    isAgentRunning(sessionId: string): boolean;
    /** Where the regular window's tabs are saved across launches; none for incognito. */
    storeFile?: string;
};

type PageEntry = {
    view: WebContentsView;
    /** Chromium's history length/index at the last main-frame commit (to tell replaced entries). */
    /** Whether the saved tabs are reopened (the "Continue where you left off" startup). Default true. */
    restoreTabs?: boolean;
    lastNav: { length: number; index: number };
    lastPointerDownAt: number;
};

type DevtoolsEntry = {
    view: WebContentsView;
    target: Electron.WebContents;
    bounds: Rect | null;
    primed: boolean;
    quietClose: boolean;
};

type OverlayEntry = {
    view: WebContentsView;
    docId: string;
    focusable: boolean;
    shown: boolean;
};

export class TabManager {
    readonly shell: Electron.WebContents;
    private readonly win: BrowserWindow;
    private readonly opts: TabManagerOptions;

    private tabs: TabData[];
    private groups: TabGroup[] = [];
    /** Whether tabs came from this launch's store/defaults (true) or may still be replaced by the UI's legacy localStorage copy. */
    private loadedFromStore: boolean;
    private initialized = false;
    private readyResolve!: () => void;
    /** Resolves once the UI has loaded and asked for the tabs (page views exist from then on). */
    readonly ready: Promise<void>;

    private readonly pages = new Map<string, PageEntry>();
    private readonly devtools = new Map<string, DevtoolsEntry>();
    private readonly overlays = new Map<string, OverlayEntry>();
    /** Where each tab's DevTools goes, as last reported (it can arrive before the host exists). */
    private readonly devtoolsBounds = new Map<string, Rect | null>();
    private readonly errors = new Map<string, TabError>();
    private readonly zoom = new Map<string, number>();
    private readonly audible = new Set<string>();
    private readonly muted = new Set<string>();
    /** Tabs whose current entry was just navigated to (typed URL, back, forward): the next commit replaces it. */
    private readonly pendingNav = new Set<string>();
    private readonly openerOf = new Map<string, string>();
    private closed: ClosedTab[] = [];
    private readonly agentTabs = new Map<string, string>();

    private pageArea: Rect;
    /** The page area's distance from the window's right and bottom edges, to re-lay out on resize before the UI reports. */
    private pageInsets: { right: number; bottom: number } | null = null;
    private trackMouse = false;
    /** Who should have keyboard focus (see "Keyboard focus" below); null means the UI. */
    private intendedFocus: Electron.WebContents | null = null;
    /** Who had it before a focusable overlay took it, to give it back when that overlay hides. */
    private focusBeforeOverlay: Electron.WebContents | null = null;
    private lastPointerDown: { contents: Electron.WebContents | null; at: number } = { contents: null, at: 0 };
    private stateScheduled = false;
    private saveTimer: NodeJS.Timeout | null = null;
    private destroyed = false;

    constructor(opts: TabManagerOptions) {
        this.opts = opts;
        this.win = opts.win;
        this.shell = opts.win.webContents;
        this.ready = new Promise((resolve) => { this.readyResolve = resolve; });
        const stored = opts.storeFile && opts.restoreTabs !== false ? readStore(opts.storeFile) : null;
        this.tabs = stored?.tabs ?? defaultTabs(opts.kind.incognito, newId, opts.kind.initialUrl);
        this.groups = stored?.groups ?? [];
        this.tidy();
        this.loadedFromStore = !!stored;
        const [width, height] = this.win.getContentSize();
        this.pageArea = { x: 0, y: 88, width, height: Math.max(1, height - 88) };

        this.win.on("resize", () => this.onWindowResize());
        this.win.on("closed", () => this.destroy());
        this.watchFocus(this.shell);
    }

    // ---- State to the renderer ---------------------------------------------

    /**
     * Called once per UI load with the tab list the UI kept in localStorage before tabs moved to
     * main; it is used only if nothing was saved here yet. Returns the state to render first.
     */
    init(legacyTabs: unknown): TabsState {
        if (!this.loadedFromStore && !this.initialized) {
            const legacy = normalizeTabs(legacyTabs, newId);
            if (legacy) this.tabs = legacy;
            this.loadedFromStore = true;
        }
        this.initialized = true;
        this.syncViews();
        this.readyResolve();
        this.changed();
        return this.state();
    }

    state(): TabsState {
        return {
            tabs: this.tabs.map((t) => ({
                ...t,
                history: [...t.history],
                webContentsId: this.pages.get(t.id)?.view.webContents.id ?? null,
                zoom: this.zoom.get(t.id) ?? 1,
                audible: this.audible.has(t.id),
                muted: this.muted.has(t.id),
                error: this.errors.get(t.id),
                hidden: isTabHidden(t, this.groups, this.agentTabs),
            })),
            closedCount: this.closed.length,
            agentTabs: Object.fromEntries(this.agentTabs),
            groups: this.groups.map((g) => ({ ...g })),
        };
    }

    /** Coalesces every change in this tick into one `tabs:state`, re-lays out and saves. */
    private changed() {
        if (this.destroyed) return;
        this.tidy();
        this.layout();
        this.scheduleSave();
        if (this.stateScheduled) return;
        this.stateScheduled = true;
        setImmediate(() => {
            this.stateScheduled = false;
            if (!this.destroyed && !this.shell.isDestroyed()) this.shell.send("tabs:state", this.state());
        });
    }

    private emit(event: TabEvent) {
        if (!this.shell.isDestroyed()) this.shell.send("tabs:event", event);
    }

    private scheduleSave() {
        const file = this.opts.storeFile;
        if (!file || !this.initialized) return;
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            void writeStore(file, this.tabs, this.groups);
        }, 400);
    }

    // ---- Lookups -------------------------------------------------------------

    tab(id: string | undefined): TabData | undefined {
        return id ? this.tabs.find((t) => t.id === id) : undefined;
    }

    activeTab(): TabData | undefined {
        return this.tabs.find((t) => t.isActive);
    }

    pageOf(tabId: string | undefined): Electron.WebContents | undefined {
        const wc = tabId ? this.pages.get(tabId)?.view.webContents : undefined;
        return wc && !wc.isDestroyed() ? wc : undefined;
    }

    /** All page webContents of this window. */
    pageContents(): Electron.WebContents[] {
        return [...this.pages.values()].map((p) => p.view.webContents).filter((wc) => !wc.isDestroyed());
    }

    tabIdOf(contents: Electron.WebContents): string | undefined {
        for (const [tabId, entry] of this.pages) if (entry.view.webContents === contents) return tabId;
        return undefined;
    }

    private patch(tabId: string, patch: Partial<TabData> | ((tab: TabData) => TabData)) {
        let hit = false;
        this.tabs = this.tabs.map((t) => {
            if (t.id !== tabId) return t;
            hit = true;
            return typeof patch === "function" ? patch(t) : { ...t, ...patch };
        });
        if (hit) this.changed();
    }

    // ---- Intents -------------------------------------------------------------

    /** Opens a tab. `id` may come from the UI (it animates the new tab in). Returns its id. */
    create(url: string, opts: InsertOptions & { id?: string } = {}): string {
        const id = opts.id && !this.tab(opts.id) ? opts.id : newId();
        const tab = makeTab(id, url || NEW_TAB_URL, !opts.background);
        if (opts.openerId && this.tab(opts.openerId)) this.openerOf.set(id, opts.openerId);
        this.tabs = insertTab(this.tabs, tab, opts, (tabId) => this.openerOf.get(tabId));
        // A tab opened from a grouped tab joins its group.
        const openerGroup = this.tab(opts.openerId)?.groupId;
        if (openerGroup) this.tabs = this.tabs.map((t) => (t.id === id ? { ...t, groupId: openerGroup } : t));
        this.syncViews();
        this.changed();
        return id;
    }

    activate(id: string) {
        const next = activateTab(this.tabs, id);
        if (next === this.tabs) return;
        this.tabs = next;
        this.changed();
    }

    close(id: string) {
        const result = removeTab(this.tabs, id, newId);
        if (result.tabs === this.tabs) return;
        this.tabs = result.tabs;
        if (result.closed) this.closed = pushClosed(this.closed, [result.closed]);
        this.forgetTab(id);
        this.syncViews();
        this.changed();
    }

    closeOthers(keepId: string, onlyToRight: boolean) {
        const before = new Set(this.tabs.map((t) => t.id));
        const result = removeOtherTabs(this.tabs, keepId, onlyToRight);
        if (result.tabs === this.tabs) return;
        this.tabs = result.tabs;
        this.closed = pushClosed(this.closed, result.closed);
        const kept = new Set(this.tabs.map((t) => t.id));
        for (const id of before) if (!kept.has(id)) this.forgetTab(id);
        this.syncViews();
        this.changed();
    }

    /** Brings back the most recently closed tab; returns its id. */
    reopenClosed(): string | null {
        const [last, ...rest] = this.closed;
        if (!last) return null;
        this.closed = rest;
        this.tabs = restoreTab(this.tabs, last);
        this.syncViews();
        this.changed();
        return last.tab.id;
    }

    /**
     * `movedId` is the tab a drag moved. `groupId` says which group it was dropped in (null: none);
     * left out, where it landed decides.
     */
    reorder(order: string[], movedId?: string, groupId?: string | null) {
        let next = reorderTabs(this.tabs, order);
        if (movedId && groupId === undefined) next = regroupMoved(next, movedId);
        else if (movedId) {
            const target = groupId && this.group(groupId) ? groupId : undefined;
            next = next.map((t) => {
                if (t.id !== movedId || t.groupId === target) return t;
                const { groupId: _old, ...rest } = t;
                return target ? { ...rest, groupId: target } : rest;
            });
        }
        if (next === this.tabs) return;
        this.tabs = next;
        this.changed();
    }

    // ---- Tab groups ----------------------------------------------------------

    /** Restores the group rules after any change (contiguous groups, none empty). */
    private tidy() {
        const tidied = tidyGroups(this.tabs, this.groups);
        this.tabs = tidied.tabs;
        this.groups = tidied.groups;
    }

    group(groupId: string | undefined): TabGroup | undefined {
        return groupId ? this.groups.find((g) => g.id === groupId) : undefined;
    }

    /** Groups tabs into a new group (named "" until you name it); returns its id. */
    createGroup(tabIds: string[], opts: { name?: string; color?: GroupColor; collapsed?: boolean; sessionId?: string; id?: string } = {}): string | null {
        const ids = tabIds.filter((id) => this.tab(id));
        if (ids.length === 0) return null;
        const used = new Set(this.groups.map((g) => g.color));
        const group: TabGroup = {
            id: opts.id && !this.group(opts.id) ? opts.id : newId(),
            name: (opts.name ?? "").trim(),
            color: opts.color ?? GROUP_COLORS.find((c) => c !== "grey" && !used.has(c)) ?? GROUP_COLORS[1],
            collapsed: !!opts.collapsed,
            ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        };
        const next = groupTabs(this.tabs, this.groups, ids, group);
        this.tabs = next.tabs;
        this.groups = next.groups;
        this.changed();
        return group.id;
    }

    addToGroup(tabId: string, groupId: string, index?: number) {
        const next = addTabToGroup(this.tabs, this.groups, tabId, groupId, index);
        if (next.tabs === this.tabs) return;
        this.tabs = next.tabs;
        this.groups = next.groups;
        this.changed();
    }

    removeFromGroup(tabId: string) {
        const next = removeTabFromGroup(this.tabs, this.groups, tabId);
        if (next.tabs === this.tabs) return;
        this.tabs = next.tabs;
        this.groups = next.groups;
        this.changed();
    }

    ungroup(groupId: string) {
        if (!this.group(groupId)) return;
        const next = ungroup(this.tabs, this.groups, groupId);
        this.tabs = next.tabs;
        this.groups = next.groups;
        this.changed();
    }

    /** Closes every tab of the group. */
    closeGroup(groupId: string) {
        const ids = this.tabs.filter((t) => t.groupId === groupId).map((t) => t.id);
        for (const id of ids) this.close(id);
    }

    updateGroup(groupId: string, patch: { name?: string; color?: GroupColor; collapsed?: boolean }) {
        const group = this.group(groupId);
        if (!group) return;
        const next: TabGroup = {
            ...group,
            ...(typeof patch.name === "string" ? { name: patch.name.trim().slice(0, 60) } : {}),
            ...(patch.color && (GROUP_COLORS as readonly string[]).includes(patch.color) ? { color: patch.color } : {}),
            ...(typeof patch.collapsed === "boolean" ? { collapsed: patch.collapsed } : {}),
        };
        if (next.name === group.name && next.color === group.color && next.collapsed === group.collapsed) return;
        this.groups = this.groups.map((g) => (g.id === groupId ? next : g));
        this.changed();
    }

    /** Moves a group before the tab `beforeId` (null = the end). */
    moveGroup(groupId: string, beforeId: string | null) {
        const next = moveGroup(this.tabs, groupId, beforeId);
        if (next === this.tabs) return;
        this.tabs = next;
        this.changed();
    }

    /** A new tab at the end of a group. */
    newTabInGroup(groupId: string, id?: string): string | null {
        const last = [...this.tabs].reverse().find((t) => t.groupId === groupId);
        if (!last) return null;
        return this.create(NEW_TAB_URL, { id, openerId: last.id });
    }

    /** Puts the agent's tab in the conversation's own group (made on first use). */
    private joinAgentGroup(sessionId: string, tabId: string, title?: string) {
        if (!this.tab(tabId)) return;
        const existing = this.groups.find((g) => g.sessionId === sessionId);
        if (existing) {
            if (this.tab(tabId)?.groupId !== existing.id) this.addToGroup(tabId, existing.id);
            return;
        }
        this.createGroup([tabId], { name: (title ?? "").trim().slice(0, 40) || "Agent task", color: "purple", collapsed: true, sessionId });
    }

    /** A conversation was deleted: its group stays as an ordinary one (the tabs are yours now). */
    forgetSession(sessionId: string) {
        this.agentTabs.delete(sessionId);
        const group = this.groups.find((g) => g.sessionId === sessionId);
        if (group) this.groups = this.groups.map((g) => (g.id === group.id ? { id: g.id, name: g.name, color: g.color, collapsed: false } : g));
        this.changed();
    }

    /** Loads `url` in a tab as a new history entry. */
    navigate(tabId: string, url: string) {
        const tab = this.tab(tabId);
        if (!tab || !url) return;
        if (!isInternalUrl(url)) this.pendingNav.add(tabId);
        else this.pendingNav.delete(tabId);
        this.tabs = this.tabs.map((t) => (t.id === tabId ? navigateTab(t, url) : t));
        this.errors.delete(tabId);
        const page = this.pageOf(tabId);
        if (page && !isInternalUrl(url)) loadInto(page, url);
        this.syncViews();
        this.changed();
    }

    back(tabId: string) {
        this.step(tabId, -1);
    }

    forward(tabId: string) {
        this.step(tabId, 1);
    }

    private step(tabId: string, delta: -1 | 1) {
        const tab = this.tab(tabId);
        const next = tab && stepTabHistory(tab, delta);
        if (!next) return;
        if (isInternalUrl(next.url)) this.pendingNav.delete(tabId);
        else this.pendingNav.add(tabId);
        this.tabs = this.tabs.map((t) => (t.id === tabId ? next : t));
        this.errors.delete(tabId);
        const page = this.pageOf(tabId);
        if (page && !isInternalUrl(next.url)) loadInto(page, next.url);
        this.syncViews();
        this.changed();
    }

    /** An internal page moved the tab somewhere itself (New Tab -> Chat, Chat -> New Tab, ...). */
    commitUrl(tabId: string, url: string) {
        const tab = this.tab(tabId);
        if (!tab || !url) return;
        this.tabs = this.tabs.map((t) => (t.id === tabId ? commitTabUrl(t, url, false) : t));
        const page = this.pageOf(tabId);
        if (page && !isInternalUrl(url) && page.getURL() !== url) loadInto(page, url);
        this.syncViews();
        this.changed();
    }

    setTitle(tabId: string, title: string) {
        const next = title.trim();
        const tab = this.tab(tabId);
        if (!next || !tab || tab.title === next) return;
        this.patch(tabId, { title: next });
    }

    reload(tabId: string, ignoreCache = false) {
        const page = this.pageOf(tabId);
        if (!page) {
            // Its renderer went away entirely: start the page over in a new view.
            this.errors.delete(tabId);
            this.syncViews();
            this.changed();
            return;
        }
        // A failed load never committed, so reload() would re-run the previous page.
        const error = this.errors.get(tabId);
        if (error?.kind === "load") {
            this.errors.delete(tabId);
            loadInto(page, error.url);
            this.changed();
            return;
        }
        if (ignoreCache) page.reloadIgnoringCache();
        else page.reload();
    }

    stop(tabId: string) {
        this.pageOf(tabId)?.stop();
    }

    toggleMuted(tabId: string) {
        const page = this.pageOf(tabId);
        if (!page) return;
        const muted = !page.isAudioMuted();
        page.setAudioMuted(muted);
        if (muted) this.muted.add(tabId);
        else this.muted.delete(tabId);
        this.changed();
    }

    /** Ctrl +/-/0: Chrome's layout zoom presets. Chromium zooms per site, so every tab is re-read. */
    changeZoom(tabId: string, direction: 1 | -1 | 0) {
        const page = this.pageOf(tabId);
        if (!page) return;
        const current = page.getZoomFactor();
        page.setZoomFactor(direction === 0 ? 1 : nextZoomStep(current, direction));
        // Reset also undoes a trackpad pinch (visual zoom): clamping its range to 1 snaps it back.
        if (direction === 0) {
            page.setVisualZoomLevelLimits(1, 1).then(() => allowPinch(page)).catch(() => {});
        }
        for (const id of this.pages.keys()) this.readZoom(id, false);
        this.changed();
    }

    private readZoom(tabId: string, notify = true) {
        const page = this.pageOf(tabId);
        if (!page) return;
        const factor = page.getZoomFactor();
        if (this.zoom.get(tabId) === factor) return;
        this.zoom.set(tabId, factor);
        if (notify) this.changed();
    }

    find(tabId: string, query: string, forward: boolean, findNext: boolean) {
        const page = this.pageOf(tabId);
        if (!page) return;
        if (!query) {
            page.stopFindInPage("clearSelection");
            return;
        }
        // Electron's findNext means "start a new find session" (true for a new query), the
        // opposite of the UI's "go to the next match of the same query".
        page.findInPage(query, { forward, findNext: !findNext });
    }

    stopFind(tabId: string) {
        this.pageOf(tabId)?.stopFindInPage("clearSelection");
    }

    /** The page context menu's actions. */
    pageCommand(tabId: string, command: PageCommand, arg?: unknown) {
        const page = this.pageOf(tabId);
        if (!page) return;
        switch (command) {
        case "copy": page.copy(); break;
        case "cut": page.cut(); break;
        case "paste": page.paste(); break;
        case "undo": page.undo(); break;
        case "redo": page.redo(); break;
        case "selectAll": page.selectAll(); break;
        case "print": page.print(); break;
        case "replaceMisspelling": if (typeof arg === "string") page.replaceMisspelling(arg); break;
        case "downloadURL": if (typeof arg === "string" && arg) page.downloadURL(arg); break;
        case "copyImageAt": {
            const point = arg as { x?: unknown; y?: unknown } | undefined;
            if (typeof point?.x === "number" && typeof point?.y === "number") page.copyImageAt(Math.round(point.x), Math.round(point.y));
            break;
        }
        }
    }

    /** Gives keyboard focus to a tab's page (switching to a page, Escape from the omnibox, ...). */
    focusPage(tabId: string) {
        const tab = this.tab(tabId);
        const page = this.pageOf(tabId);
        if (!tab?.isActive || !page) return;
        page.focus();
    }

    /** The UI reports where the page area is (window coordinates, DIPs). */
    setPageArea(rect: Rect) {
        if (!isRect(rect)) return;
        this.pageArea = rect;
        const [width, height] = this.win.getContentSize();
        this.pageInsets = { right: width - (rect.x + rect.width), bottom: height - (rect.y + rect.height) };
        this.layout();
    }

    setTrackMouse(on: boolean) {
        this.trackMouse = on;
    }

    private onWindowResize() {
        // Keep the page area's edges where they were until the UI reports the new layout.
        if (this.pageInsets) {
            const [width, height] = this.win.getContentSize();
            this.pageArea = {
                ...this.pageArea,
                width: Math.max(1, width - this.pageInsets.right - this.pageArea.x),
                height: Math.max(1, height - this.pageInsets.bottom - this.pageArea.y),
            };
        }
        this.layout();
    }

    // ---- Page views --------------------------------------------------------------

    /** Creates views for tabs that show web pages and drops those of tabs that no longer do. */
    private syncViews() {
        if (!this.initialized || this.destroyed) return;
        const wanted = new Set(this.tabs.filter((t) => !isInternalUrl(t.url)).map((t) => t.id));
        for (const tabId of [...this.pages.keys()]) {
            if (!wanted.has(tabId)) this.destroyPage(tabId);
        }
        let added = false;
        for (const tab of this.tabs) {
            if (wanted.has(tab.id) && !this.pages.has(tab.id)) {
                this.createPage(tab);
                added = true;
            }
        }
        if (added) this.raiseAuxiliaryViews();
    }

    private createPage(tab: TabData) {
        const { kind } = this.opts;
        const view = new WebContentsView({
            webPreferences: {
                preload: this.opts.guestPreload,
                // Main decides where a window's pages live: an incognito window's are always
                // in its in-memory partition.
                partition: kind.partition,
                contextIsolation: true,
                nodeIntegration: false,
                // Despite the name, this only makes the preload run in subframes too (Node stays
                // off): the agent's click-listener hooks must be in cross-origin iframes as well.
                nodeIntegrationInSubFrames: true,
                // The agent keeps working while the window is in the background; don't let
                // Chromium throttle the page it's driving.
                backgroundThrottling: false,
                additionalArguments: this.opts.pageArguments,
            },
        });
        const wc = view.webContents;
        // Last line of defence: an incognito page that somehow landed in an on-disk session
        // never gets to load anything.
        if (kind.incognito && wc.session.isPersistent()) {
            console.error("[Incognito] Destroying a page view attached to a persistent session.");
            wc.close();
            return;
        }
        view.setBackgroundColor("#0f0f10");
        view.setVisible(false);
        view.setBounds(this.pageArea);
        const entry: PageEntry = { view, lastNav: { length: -1, index: -1 }, lastPointerDownAt: 0 };
        this.pages.set(tab.id, entry);
        registerView(wc, "page", this.shell, tab.id);
        this.win.contentView.addChildView(view);
        this.opts.setUpPage(wc);
        this.watchFocus(wc);
        this.wirePage(tab.id, entry);
        // Its first commit is the tab's current entry (post-redirect), not a new one.
        this.pendingNav.add(tab.id);
        loadInto(wc, tab.url);
    }

    private destroyPage(tabId: string) {
        const entry = this.pages.get(tabId);
        if (!entry) return;
        this.pages.delete(tabId);
        this.destroyDevtools(tabId);
        this.pendingNav.delete(tabId);
        this.errors.delete(tabId);
        this.audible.delete(tabId);
        this.muted.delete(tabId);
        this.zoom.delete(tabId);
        this.win.contentView.removeChildView(entry.view);
        const wc = entry.view.webContents;
        if (!wc.isDestroyed()) wc.close();
    }

    /** A closed tab's leftovers. */
    private forgetTab(tabId: string) {
        this.openerOf.delete(tabId);
        this.devtoolsBounds.delete(tabId);
        for (const [opened, opener] of this.openerOf) if (opener === tabId) this.openerOf.delete(opened);
    }

    private wirePage(tabId: string, entry: PageEntry) {
        const wc = entry.view.webContents;

        // Destroyed under us (not by destroyPage): drop the view; the tab shows the crash page.
        wc.once("destroyed", () => {
            if (this.destroyed || this.pages.get(tabId) !== entry) return;
            this.pages.delete(tabId);
            this.destroyDevtools(tabId);
            this.win.contentView.removeChildView(entry.view);
            if (this.tab(tabId)) {
        case "savePage": void this.savePage(page); break;
                this.errors.set(tabId, { kind: "crash" });
                this.patch(tabId, { isLoading: false });
            }
        });

        wc.setWindowOpenHandler((details) => {
            // target="_blank", window.open: a new tab, not a window. Ctrl/middle-click arrive as
            // "background-tab" and, like Chrome, don't take focus.
            setImmediate(() => this.openFromPage(tabId, details.url, details.disposition));
            return { action: "deny" };
    /** "Save page as…": the page as HTML (with its files) or as a PDF, where the user picks. */
    private async savePage(page: Electron.WebContents) {
        const name = (page.getTitle() || "page").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80) || "page";
        const result = await dialog.showSaveDialog(this.win, {
            defaultPath: `${name}.html`,
            filters: [{ name: "Web page (HTML)", extensions: ["html"] }, { name: "PDF", extensions: ["pdf"] }],
        });
        if (result.canceled || !result.filePath || page.isDestroyed()) return;
        try {
            if (/\.pdf$/i.test(result.filePath)) await fsp.writeFile(result.filePath, await page.printToPDF({}));
            else await page.savePage(result.filePath, "HTMLComplete");
        } catch (error) {
            console.warn("[Tabs] Could not save the page.", error);
        }
    }

        });

        wc.on("did-start-loading", () => {
            this.errors.delete(tabId);
            this.patch(tabId, { isLoading: true });
        });

        // did-finish-load never fires for failed or stopped loads; this always does.
        wc.on("did-stop-loading", () => {
            this.pendingNav.delete(tabId);
            this.patch(tabId, { isLoading: false });
        });

        // Whether each main-frame commit replaced the current entry (location.replace,
        // replaceState, client-side redirect) or added one, judged from Chromium's own history.
        const reportCommit = (url: string) => {
            const history = wc.navigationHistory;
            const length = history.length();
            const index = history.getActiveIndex();
            const replaced = length === entry.lastNav.length && index === entry.lastNav.index;
            entry.lastNav = { length, index };
            // A commit right after a typed URL / back / forward is that destination (post-redirect).
            const fromPending = this.pendingNav.delete(tabId);
            this.patch(tabId, (t) => commitTabUrl(t, url, fromPending || replaced));
        };

        wc.on("did-navigate", (_event, url) => {
            // Drop the placeholder title so the hostname fallback shows until the real one arrives.
            this.patch(tabId, (t) => (t.title === "New Tab" && !isNewTabUrl(url) ? { ...t, title: undefined } : t));
            reportCommit(url);
            this.emit({ type: "visit", tabId, url });
            this.readZoom(tabId);
        });

        wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
            if (isMainFrame) reportCommit(url);
        });

        // A trackpad pinch zooms the page natively (visual zoom, like Chrome); Chromium resets
        // the allowed range with each document.
        wc.on("dom-ready", () => allowPinch(wc));

        wc.on("did-finish-load", () => {
            allowPinch(wc);
            // page-title-updated can be missed (the title never changed): resync here.
            const liveTitle = wc.getTitle();
            this.patch(tabId, (t) => ({ ...t, isLoading: false, ...(liveTitle ? { title: liveTitle } : {}) }));
        });

        wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            // -3 is ERR_ABORTED: a stopped load or one superseded by another navigation.
            if (!isMainFrame || errorCode === -3) return;
            this.errors.set(tabId, { kind: "load", code: errorCode, description: errorDescription, url: validatedURL });
            this.patch(tabId, { isLoading: false });
        });

        wc.on("render-process-gone", () => {
            this.errors.set(tabId, { kind: "crash" });
            this.audible.delete(tabId);
            this.patch(tabId, { isLoading: false });
        });

        wc.on("page-title-updated", (_event, title) => {
            this.patch(tabId, { title: title || "Untitled" });
            const tab = this.tab(tabId);
            if (title && tab) this.emit({ type: "title", tabId, url: tab.url, title });
        });

        wc.on("page-favicon-updated", (_event, favicons) => {
            if (Array.isArray(favicons) && favicons.length > 0) this.patch(tabId, { faviconUrl: favicons[0] });
        });

        wc.on("dom-ready", () => this.readZoom(tabId));

        wc.on("context-menu", (_event, params) => {
            this.emit({
                type: "context-menu",
                tabId,
                params: {
                    x: params.x,
                    y: params.y,
                    viewX: this.pageArea.x,
                    viewY: this.pageArea.y,
                    linkURL: params.linkURL || "",
                    srcURL: params.srcURL || "",
                    mediaType: params.mediaType,
                    selectionText: params.selectionText || "",
                    isEditable: params.isEditable,
                    dictionarySuggestions: params.dictionarySuggestions ?? [],
                    editFlags: params.editFlags,
                },
            });
        });

        wc.on("update-target-url", (_event, url) => this.emit({ type: "hover-url", tabId, url }));

        wc.on("found-in-page", (_event, result) => {
            this.emit({ type: "found", tabId, activeMatch: result.activeMatchOrdinal, matches: result.matches });
        });

        wc.on("audio-state-changed", (event) => {
            if (event.audible) this.audible.add(tabId);
            else this.audible.delete(tabId);
            this.changed();
        });

        // Ctrl+wheel (a mouse, not a trackpad pinch): a layout zoom step, like Chrome.
        wc.on("zoom-changed", (_event, direction) => {
            this.changeZoom(tabId, direction === "in" ? 1 : -1);
            if (this.tab(tabId)?.isActive) this.emit({ type: "zoom-bubble", tabId });
        });

        wc.on("input-event", (_event, input) => {
            if (input.type === "mouseDown") entry.lastPointerDownAt = Date.now();
            else if (input.type === "mouseMove" && this.trackMouse && this.tab(tabId)?.isActive) {
                const mouse = input as Electron.MouseInputEvent;
                this.emit({ type: "mouse", tabId, x: mouse.x, y: mouse.y });
            }
        });
    }

    /** A page asked for a new window. */
    private openFromPage(openerId: string, url: string, disposition: string) {
        const opener = this.tab(openerId);
        if (!url || this.destroyed) return;
        // A page a running agent is driving opened a new tab: the agent carries on in the new
        // tab. It only comes to the front if you were watching the agent's tab, so an agent
        // working in the background never steals focus.
        const agentSession = opener && [...this.agentTabs].find(([sid, tabId]) => tabId === openerId && this.opts.isAgentRunning(sid))?.[0];
        if (agentSession && opener) {
            const id = this.create(url, { background: disposition === "background-tab" || !opener.isActive, openerId });
            this.agentTabs.set(agentSession, id);
            this.joinAgentGroup(agentSession, id);
            this.changed();
            return;
        }
        this.create(url, { background: disposition === "background-tab", openerId: opener ? openerId : undefined });
    }

    /** Places every view; only the active page (and its DevTools) shows. */
    private layout() {
        if (this.destroyed) return;
        const hidden = new Set(this.errors.keys());
        const placements = layoutPageViews(this.tabs, [...this.pages.keys()], this.pageArea, hidden);
        for (const { tabId, bounds, visible } of placements) {
            const view = this.pages.get(tabId)?.view;
            if (!view) continue;
            const current = view.getBounds();
            if (current.x !== bounds.x || current.y !== bounds.y || current.width !== bounds.width || current.height !== bounds.height) view.setBounds(bounds);
            if (view.getVisible() !== visible) {
                view.setVisible(visible);
                // A hidden page can't keep the keyboard (an internal page or another tab is showing).
                if (!visible && view.webContents.isFocused()) this.shell.focus();
            }
        }
        const active = this.activeTab();
        for (const [tabId, entry] of this.devtools) {
            const visible = !!entry.bounds && active?.id === tabId;
            if (entry.bounds) entry.view.setBounds(roundRect(entry.bounds));
            if (entry.view.getVisible() !== visible) entry.view.setVisible(visible);
        }
    }

    /** DevTools hosts and overlays go above the pages, overlays topmost. */
    private raiseAuxiliaryViews() {
        for (const entry of this.devtools.values()) this.win.contentView.addChildView(entry.view);
        for (const entry of this.overlays.values()) this.win.contentView.addChildView(entry.view);
    }

    // ---- DevTools ----------------------------------------------------------------
    // DevTools for one page renders in a host view docked beside it (setDevToolsWebContents),
    // so it inspects only that page, never the browser UI. A host is bound once per tab and
    // reused on reopen: rebinding to a fresh host each time would leave the old pointer dangling.

    openDevtools(tabId: string, inspectAt?: { x: number; y: number }) {
        const target = this.pageOf(tabId);
        if (!target) return;
        const inspect = () => {
            if (inspectAt && !target.isDestroyed()) target.inspectElement(Math.round(inspectAt.x), Math.round(inspectAt.y));
        };
        let entry = this.devtools.get(tabId);
        if (!entry) {
            const view = new WebContentsView({
                // An incognito window's DevTools stays in memory too.
                webPreferences: this.opts.kind.incognito ? { partition: this.opts.kind.partition } : {},
            });
            const host = view.webContents;
            if (this.opts.kind.incognito && host.session.isPersistent()) {
                console.error("[Incognito] Destroying a DevTools host attached to a persistent session.");
                host.close();
                return;
            }
            view.setVisible(false);
            registerView(host, "devtools", this.shell, tabId);
            this.opts.setUpAuxiliary(host);
            this.watchFocus(host);
            this.win.contentView.addChildView(view);
            this.raiseAuxiliaryViews();
            entry = { view, target, bounds: this.devtoolsBounds.get(tabId) ?? null, primed: false, quietClose: false };
            this.devtools.set(tabId, entry);
            const devtoolsEntry = entry;
            target.closeDevTools();
            target.setDevToolsWebContents(host);
            target.on("devtools-closed", () => {
                if (devtoolsEntry.quietClose) {
                    devtoolsEntry.quietClose = false;
                    return;
                }
                this.emit({ type: "devtools-closed", tabId });
            });
        }

        // "detach": the frontend fills its host. Docked modes leave a blank inspected-page
        // placeholder in it (the docs' setDevToolsWebContents flow uses detach too).
        target.openDevTools({ mode: "detach" });

        // A frontend that has just been attached to a fresh host loads with empty panels until
        // DevTools is closed and opened once more, so the first open of each host is "primed"
        // with one quiet close/reopen once the frontend has loaded.
        if (!entry.primed) {
            entry.primed = true;
            const host = entry.view.webContents;
            const devtoolsEntry = entry;
            const prime = () => {
                if (target.isDestroyed() || host.isDestroyed()) return;
                setTimeout(() => {
                    if (target.isDestroyed()) return;
                    devtoolsEntry.quietClose = true;
                    target.closeDevTools();
                    target.openDevTools({ mode: "detach" });
                    // The reopened frontend needs a moment before it accepts a node to select.
                    setTimeout(inspect, 700);
                    setTimeout(inspect, 1500);
                    setTimeout(inspect, 3000);
                }, 300);
            };
            if (host.getURL().startsWith("devtools://") && !host.isLoading()) prime();
            else host.once("did-finish-load", prime);
            return;
        }
        inspect();
    }

    closeDevtools(tabId: string) {
        const target = this.pageOf(tabId);
        if (target) target.closeDevTools();
    }

    /** Where the tab's docked DevTools goes (window coordinates), or null while hidden. */
    setDevtoolsBounds(tabId: string, rect: Rect | null) {
        const bounds = rect && isRect(rect) ? rect : null;
        this.devtoolsBounds.set(tabId, bounds);
        const entry = this.devtools.get(tabId);
        if (!entry) return;
        entry.bounds = bounds;
        this.layout();
    }

    private destroyDevtools(tabId: string) {
        const entry = this.devtools.get(tabId);
        if (!entry) return;
        this.devtools.delete(tabId);
        this.win.contentView.removeChildView(entry.view);
        const host = entry.view.webContents;
        if (!host.isDestroyed()) host.close();
    }

    isDevtoolsHost(contents: Electron.WebContents) {
        for (const entry of this.devtools.values()) if (entry.view.webContents === contents) return true;
        return false;
    }

    // ---- Overlays ----------------------------------------------------------------
    // The UI's popups (omnibox suggestions, menus, find bar, ...) would be hidden under the page
    // views, so they render into transparent overlay views kept above everything. The UI opens
    // each overlay itself (window.open of about:blank, named indus-overlay-<slot>-<docId>):
    // the child shares the UI's renderer process, so React portals into its document and its
    // events are handled by the UI's own code. Main adopts that child into a view here.

    /** setWindowOpenHandler's createWindow for an overlay: adopts the UI's about:blank child. */
    adoptOverlay(frameName: string, guest: Electron.WebContents): Electron.WebContents {
        const { slot, docId } = parseOverlayName(frameName) ?? { slot: frameName, docId: "" };
        // A reloaded UI opens fresh overlays; the old document's are dropped.
        for (const [name, entry] of this.overlays) {
            if (entry.docId !== docId || name === slot) this.destroyOverlay(name);
        }
        const view = new WebContentsView({ webContents: guest });
        view.setBackgroundColor("#00000000");
        view.setVisible(false);
        view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
        registerView(guest, "overlay", this.shell);
        this.opts.setUpAuxiliary(guest);
        this.watchFocus(guest);
        this.win.contentView.addChildView(view);
        const entry: OverlayEntry = { view, docId, focusable: false, shown: false };
        this.overlays.set(slot, entry);
        guest.once("destroyed", () => {
            if (this.overlays.get(slot) === entry) this.overlays.delete(slot);
        });
        return guest;
    }

    /** Shows an overlay over `rect` (window coordinates), or hides it (null). */
    setOverlay(slot: string, rect: Rect | null, focusable = false) {
        const entry = this.overlays.get(slot);
        if (!entry) return;
        entry.focusable = focusable;
        if (rect && isRect(rect)) {
            entry.view.setBounds(roundRect(rect));
            if (!entry.shown) {
                entry.shown = true;
                // Topmost among the overlays too (a context menu over a popover).
                this.win.contentView.addChildView(entry.view);
                entry.view.setVisible(true);
            }
        } else if (entry.shown) {
            entry.shown = false;
            entry.view.setVisible(false);
            const guest = entry.view.webContents;
            if (guest.isFocused() || this.intendedFocus === guest) this.focusAfterOverlay();
        }
    }

    /** Keyboard focus into an overlay (the find bar's input, a context menu's arrow keys). */
    focusOverlay(slot: string) {
        const entry = this.overlays.get(slot);
        if (!entry || entry.view.webContents.isDestroyed()) return;
        entry.focusable = true;
        entry.view.webContents.focus();
    }

    /** Keyboard focus back to the UI (it focuses one of its own elements next). */
    focusUi() {
        if (!this.shell.isDestroyed()) this.shell.focus();
    }

    // ---- Keyboard focus ---------------------------------------------------------------
    // One view of the window has keyboard focus. Two things move it that shouldn't
    // (spike 2, PLAN.md 3.1): any navigation in any view grabs it, and clicking an overlay
    // (a transparent view) takes it. So main tracks who should have it: whoever the user last
    // clicked, or whatever focus() was called on (each tracked webContents' focus() is wrapped
    // to record that: the UI's focusPage, the agent's wc.focus() before real input, ...).
    // An unrequested focus change is undone. A click into an overlay that doesn't take
    // keyboard input (a menu item, a suggestion) hands focus straight back.

    private watchFocus(contents: Electron.WebContents) {
        const nativeFocus = contents.focus.bind(contents);
        contents.focus = () => {
            this.intendFocus(contents);
            nativeFocus();
        };
        contents.on("input-event", (_event, input) => {
            if (input.type === "mouseDown") this.lastPointerDown = { contents, at: Date.now() };
        });
        contents.on("focus", () => this.onViewFocus(contents));
    }

    private overlayEntryOf(contents: Electron.WebContents): OverlayEntry | undefined {
        for (const entry of this.overlays.values()) if (entry.view.webContents === contents) return entry;
        return undefined;
    }

    private intendFocus(contents: Electron.WebContents) {
        const intoOverlay = !!this.overlayEntryOf(contents);
        const current = this.intendedFocus;
        if (intoOverlay && current !== contents && !(current && this.overlayEntryOf(current))) {
            this.focusBeforeOverlay = current;
        }
        this.intendedFocus = contents;
    }

    private intendedTarget(): Electron.WebContents {
        const target = this.intendedFocus;
        return target && !target.isDestroyed() ? target : this.shell;
    }

    private onViewFocus(contents: Electron.WebContents) {
        if (this.destroyed) return;
        const overlay = this.overlayEntryOf(contents);
        if (overlay && !overlay.focusable) {
            // A click on a menu item / suggestion: keep the keyboard where it was.
            setImmediate(() => {
                if (this.destroyed || contents.isDestroyed() || !contents.isFocused()) return;
                const target = this.intendedTarget();
                if (target !== contents) target.focus();
            });
            return;
        }
        const focusedAt = Date.now();
        const accept = () => {
            this.intendFocus(contents);
            const tabId = tabIdOfView(contents);
            if (tabId && this.pages.get(tabId)?.view.webContents === contents) this.emit({ type: "page-focus", tabId });
        };
        if (contents === this.intendedFocus || (contents === this.shell && !this.intendedFocus)) {
            accept();
            return;
        }
        // The click that focused a view is reported just after the focus change.
        setTimeout(() => {
            if (this.destroyed || contents.isDestroyed()) return;
            const pointer = this.lastPointerDown;
            if (pointer.contents === contents && Math.abs(pointer.at - focusedAt) < 400) {
                accept();
                return;
            }
            if (contents === this.intendedFocus) return;
            // Unrequested (a navigation somewhere grabbed it): give it back.
            if (contents.isFocused()) this.intendedTarget().focus();
        }, 40);
    }

    /** A focused overlay went away: back to whoever had focus before it. */
    private focusAfterOverlay() {
        const before = this.focusBeforeOverlay;
        this.focusBeforeOverlay = null;
        const target = before && !before.isDestroyed() && !this.overlayEntryOf(before) ? before : this.shell;
        // A page that is hidden by now can't take it.
        const tabId = tabIdOfView(target);
        if (tabId && !this.pages.get(tabId)?.view.getVisible()) {
            this.shell.focus();
            return;
        }
        target.focus();
    }

    private destroyOverlay(slot: string) {
        const entry = this.overlays.get(slot);
        if (!entry) return;
        this.overlays.delete(slot);
        this.win.contentView.removeChildView(entry.view);
        if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
    }

    // ---- The agent's tabs ------------------------------------------------------------

    /** Tabs that other conversations' running agents are working in. */
    private tabsBusyWithOtherAgents(sessionId: string): Set<string> {
        const busy = new Set<string>();
        for (const [sid, tabId] of this.agentTabs) {
            if (sid !== sessionId && this.opts.isAgentRunning(sid)) busy.add(tabId);
        }
        return busy;
    }

    /**
     * Picks the tab a conversation's agent works in: the tab it used before, else the tab you're
     * on (a web page or New Tab, not in use by another agent), else a new tab.
     */
    claimAgentTab(sessionId: string, title?: string): string {
        const picked = pickAgentTab(this.tabs, this.agentTabs.get(sessionId), this.tabsBusyWithOtherAgents(sessionId));
        const tabId = picked ?? this.create(NEW_TAB_URL);
        if (this.agentTabs.get(sessionId) !== tabId) {
            this.agentTabs.set(sessionId, tabId);
            this.changed();
        }
        // Every task gets its own group, collapsed down to the tab the agent is on.
        this.joinAgentGroup(sessionId, tabId, title);
        return tabId;
    }

    /** What an agent sees of its own tab (AgentTabSurface in agent.ts). */
    agentSurface(sessionId: string): AgentTabSurface | null {
        const tabId = this.agentTabs.get(sessionId) ?? this.claimAgentTab(sessionId);
        const tab = this.tab(tabId);
        if (!tab) return { mode: "closed" };
        const area = roundRect(this.pageArea);
        // The New Tab page is part of the browser UI, on screen while its tab is active.
        if (isNewTabUrl(tab.url) && tab.isActive) return { mode: "renderer", x: area.x, y: area.y, w: area.width, h: area.height };
        if (isInternalUrl(tab.url)) return { mode: "internal", url: tab.url };
        const entry = this.pages.get(tabId);
        if (!entry || entry.view.webContents.isDestroyed()) return null;
        return {
            mode: "webview",
            wcId: entry.view.webContents.id,
            x: area.x, y: area.y, w: area.width, h: area.height,
            // On screen: the agent can use real input. Otherwise it works in the background.
            visible: tab.isActive && entry.view.getVisible() && !this.win.isMinimized(),
        };
    }

    agentListTabs(sessionId: string): AgentTabInfo[] {
        const own = this.agentTabs.get(sessionId);
        return this.tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, isActive: t.isActive, isAgentTab: t.id === own }));
    }

    /**
     * The agent closes a tab (numbered as in its "Open tabs" list). Only tabs in the
     * conversation's own group qualify, so the agent can't touch yours; closing its working tab
     * moves it to a neighbour in the group, and its last tab stays.
     */
    private agentCloseTab(sessionId: string, number: number): string {
        const target = this.tabs[number - 1];
        if (!target) return `failed: there is no Tab ${number}`;
        const group = this.groups.find((g) => g.sessionId === sessionId);
        if (!group || target.groupId !== group.id) return `failed: Tab ${number} isn't one of your tabs (your tab group); only close tabs you opened for this task`;
        const mine = this.tabs.filter((t) => t.groupId === group.id);
        if (mine.length <= 1) return `failed: Tab ${number} is your only tab; navigate it somewhere instead`;
        const title = target.title || target.url;
        if (this.agentTabs.get(sessionId) === target.id) {
            const at = mine.indexOf(target);
            const next = mine[at + 1] ?? mine[at - 1];
            const foreground = target.isActive;
            this.agentTabs.set(sessionId, next.id);
            this.close(target.id);
            if (foreground) this.activate(next.id);
            return `closed Tab ${number} (${title}); you are now working in ${next.title || next.url}`;
        }
        this.close(target.id);
        return `closed Tab ${number} (${title})`;
    }

    /** The bridge agent.ts uses for one conversation's agent. */
    agentBridge(sessionId: string): AgentTabBridge {
        const normalize = (u: string) => u.replace(/\/$/, "");
        return {
            surface: async () => this.agentSurface(sessionId),
            openTab: async (url) => {
                const current = this.agentTabs.get(sessionId);
                // Follow along on screen only if you're looking at this agent's tab.
                const foreground = !!this.tab(current)?.isActive;
                const tabId = this.create(url, { background: !foreground, openerId: current });
                this.agentTabs.set(sessionId, tabId);
                this.joinAgentGroup(sessionId, tabId);
                this.changed();
            },
            navigate: async (url) => {
                const tabId = this.agentTabs.get(sessionId) ?? this.claimAgentTab(sessionId);
                if (url === "back") this.back(tabId);
                else this.navigate(tabId, url);
            },
            switchToTab: async (url) => {
                const busy = this.tabsBusyWithOtherAgents(sessionId);
                const target = this.tabs.find((t) => !busy.has(t.id) && normalize(t.url) === normalize(url));
                if (!target) return false;
                const foreground = !!this.tab(this.agentTabs.get(sessionId))?.isActive;
                this.agentTabs.set(sessionId, target.id);
                this.joinAgentGroup(sessionId, target.id);
                if (foreground && !target.isActive) this.activate(target.id);
                this.changed();
                return true;
            },
            listTabs: async () => this.agentListTabs(sessionId),
            closeTab: async (number) => this.agentCloseTab(sessionId, number),
        };
    }

    // ---- Teardown --------------------------------------------------------------------

    private destroy() {
        if (this.destroyed) return;
        if (this.saveTimer && this.opts.storeFile) {
            clearTimeout(this.saveTimer);
            void writeStore(this.opts.storeFile, this.tabs, this.groups);
        }
        this.destroyed = true;
        for (const tabId of [...this.devtools.keys()]) this.destroyDevtools(tabId);
        for (const entry of this.pages.values()) {
            if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
        }
        this.pages.clear();
        for (const entry of this.overlays.values()) {
            if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
        }
        this.overlays.clear();
    }
}

// ---- Helpers --------------------------------------------------------------------------

function newId() {
    return globalThis.crypto.randomUUID();
}

function loadInto(contents: Electron.WebContents, url: string) {
    // Load failures surface through did-fail-load; the promise rejecting isn't news.
    contents.loadURL(url).catch(() => {});
}

function isRect(rect: unknown): rect is Rect {
    const r = rect as Rect;
    return !!r && [r.x, r.y, r.width, r.height].every((n) => typeof n === "number" && Number.isFinite(n)) && r.width > 0 && r.height > 0;
}

function roundRect(rect: Rect): Rect {
    return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
    };
}

export const OVERLAY_FRAME_PREFIX = "indus-overlay-";

/** "indus-overlay-<slot>-<docId>" -> its parts. */
export function parseOverlayName(frameName: string): { slot: string; docId: string } | null {
    if (!frameName.startsWith(OVERLAY_FRAME_PREFIX)) return null;
    const rest = frameName.slice(OVERLAY_FRAME_PREFIX.length);
    const cut = rest.lastIndexOf("-");
    if (cut <= 0) return null;
    return { slot: rest.slice(0, cut), docId: rest.slice(cut + 1) };
}

/** Native pinch zoom up to 4x (it doesn't fire zoom-changed; ctrl+wheel does). */
function allowPinch(contents: Electron.WebContents) {
    if (!contents.isDestroyed()) contents.setVisualZoomLevelLimits(1, 4).catch(() => {});
}

function readStore(file: string): { tabs: TabData[]; groups: TabGroup[] } | null {
    try {
        const saved = JSON.parse(readFileSync(file, "utf-8"));
        const tabs = normalizeTabs(saved?.tabs, newId);
        // Version 1 files have no groups.
        return tabs ? { tabs, groups: normalizeGroups(saved?.groups) } : null;
    } catch {
        return null;
    }
}

let writeSeq = 0;

/** Atomic: written to a temp file, then renamed over the old one. */
async function writeStore(file: string, tabs: TabData[], groups: TabGroup[]) {
    const tmp = `${file}.${process.pid}.${++writeSeq}.tmp`;
    try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify({ version: 2, tabs, groups }));
        await fsp.rename(tmp, file);
    } catch (error) {
        console.warn("[Tabs] Could not save the tab list:", error);
    }
}
