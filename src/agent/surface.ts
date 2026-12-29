/**
 * The agent's tab as the main process sees it: what the UI reports about it, and the
 * WebContents (with on-screen bounds) that observation and input go to.
 */
import { webContents as allWebContents } from "electron";
import { getMainWindow } from "../windows";

/** What the UI reports about an agent's own tab. */
export type AgentTabSurface =
    | { mode: "webview"; wcId: number | null; x: number; y: number; w: number; h: number; visible: boolean }
    /** The New Tab page, on screen (it's part of the browser window, not a webview). */
    | { mode: "renderer"; x: number; y: number; w: number; h: number }
    /** A browser page (New Tab, History, ...) that isn't on screen, so there's nothing to see or use. */
    | { mode: "internal"; url: string }
    | { mode: "closed" };

export type AgentTabInfo = { id: string; url: string; title?: string; isActive: boolean; isAgentTab: boolean };

/** How an agent reaches its own tab. Implemented by main against the UI. */
export type AgentTabBridge = {
    surface(): Promise<AgentTabSurface | null>;
    /** Opens `url` in a new tab, which becomes the agent's tab. */
    openTab(url: string): Promise<void>;
    /** Loads `url` (or "back") in the agent's tab. */
    navigate(url: string): Promise<void>;
    /** Makes an open tab showing `url` the agent's tab. False if there's none it may use. */
    switchToTab(url: string): Promise<boolean>;
    listTabs(): Promise<AgentTabInfo[]>;
    /**
     * Closes tab number `tab` (1-based, as listed to the agent). Only tabs in the agent's own
     * group may be closed. Returns what happened, to show the agent.
     */
    closeTab(tab: number): Promise<string>;
};

/** The agent's tab was closed under it; retrying won't help. */
export class AgentTabClosedError extends Error {
    constructor() {
        super("The agent's tab was closed.");
        this.name = "AgentTabClosedError";
    }
}

export type ActiveSurface = {
    wc: Electron.WebContents;
    x: number;
    y: number;
    w: number;
    h: number;
    kind: "webview" | "renderer";
    /** On screen, so native input reaches it. Otherwise the agent uses backgroundInput. */
    foreground: boolean;
};

/** What the UI says about the agent's own tab. Throws AgentTabClosedError once it's closed. */
export async function getAgentSurfaceInfo(tabs: AgentTabBridge): Promise<Exclude<AgentTabSurface, { mode: "closed" }> | null> {
    const info = await tabs.surface().catch(() => null);
    if (info?.mode === "closed") throw new AgentTabClosedError();
    return info;
}

/** The agent's own tab: its guest WebContents (or the on-screen New Tab page) and bounds in window space. */
export async function getAgentSurface(tabs: AgentTabBridge): Promise<ActiveSurface | null> {
    const info = await getAgentSurfaceInfo(tabs);
    if (!info || info.mode === "internal") return null;

    // A minimized or hidden window drops native input just like a background tab does.
    const win = getMainWindow();
    const windowShown = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();

    if (info.mode === "renderer") {
        if (!win) return null;
        return { wc: win.webContents, x: info.x, y: info.y, w: info.w, h: info.h, kind: "renderer", foreground: windowShown };
    }

    if (!info.wcId) {
        // Can happen briefly while a new tab/webview is being attached.
        console.warn("Agent's webview exists but its guest WebContents is not ready yet");
        return null;
    }
    const guestWc = allWebContents.fromId(info.wcId);
    if (!guestWc || guestWc.isDestroyed()) {
        console.error("Could not find the agent's webview WebContents");
        return null;
    }
    return { wc: guestWc, x: info.x, y: info.y, w: info.w, h: info.h, kind: "webview", foreground: info.visible && windowShown };
}

/**
 * Runs a script in the page's current main frame. Unlike WebContents.executeJavaScript,
 * this doesn't wait for the page to finish loading. Returns undefined on error or timeout.
 */
export async function runInMainFrame<T>(wc: Electron.WebContents, code: string, timeoutMs: number): Promise<T | undefined> {
    if (wc.isDestroyed()) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    try {
        return await Promise.race([wc.mainFrame.executeJavaScript(code) as Promise<T>, timeout]);
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}
