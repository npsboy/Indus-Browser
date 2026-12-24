/**
 * Which webContents are what. Pages, DevTools hosts and popup overlays are WebContentsViews
 * owned by TabManager (tabManager.ts); this tiny registry lets other modules (privacy, chat
 * read_page, eval mode, shortcuts) ask about a webContents without importing TabManager.
 * Before PLAN.md 3.1 they checked `getType() === "webview"` and `hostWebContents`.
 */

import { webContents } from "electron";

export type ViewRole = "page" | "devtools" | "overlay";

type Entry = { role: ViewRole; shell: Electron.WebContents; tabId?: string };

const entries = new Map<number, Entry>();

export function registerView(contents: Electron.WebContents, role: ViewRole, shell: Electron.WebContents, tabId?: string) {
    const id = contents.id;
    entries.set(id, { role, shell, tabId });
    contents.once("destroyed", () => {
        if (entries.get(id)?.shell === shell) entries.delete(id);
    });
}

/** A web page shown in a tab (not the browser UI, a DevTools frontend or an overlay). */
export function isTabPage(contents: Electron.WebContents | null | undefined): contents is Electron.WebContents {
    return !!contents && !contents.isDestroyed() && entries.get(contents.id)?.role === "page";
}

export function viewRole(contents: Electron.WebContents): ViewRole | undefined {
    return entries.get(contents.id)?.role;
}

/** The browser UI (window shell) a registered view belongs to. */
export function shellOfView(contents: Electron.WebContents): Electron.WebContents | undefined {
    const shell = entries.get(contents.id)?.shell;
    return shell && !shell.isDestroyed() ? shell : undefined;
}

/** The tab a page or DevTools host belongs to. */
export function tabIdOfView(contents: Electron.WebContents): string | undefined {
    return entries.get(contents.id)?.tabId;
}

/** Every open tab page, optionally only those of one window's shell. */
export function allTabPages(shell?: Electron.WebContents): Electron.WebContents[] {
    const out: Electron.WebContents[] = [];
    for (const [id, entry] of entries) {
        if (entry.role !== "page" || (shell && entry.shell !== shell)) continue;
        const contents = webContents.fromId(id);
        if (contents && !contents.isDestroyed()) out.push(contents);
    }
    return out;
}
