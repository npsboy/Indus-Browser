import { app, BrowserWindow, clipboard, session, shell, webContents } from "electron";
import path from "path";
import { ipcMain } from "electron";
import { readFileSync } from "fs";
import { createAgentRuntime, type AgentRunResult, type AgentRuntime, type AgentTabInfo, type AgentTabSurface } from "./agent/agent";
import { sanitizeChatContext, type AgentRunRequest } from "./agent/session";
import { askDecider, buildMessages, LlmEndpointError, postLlm, readCompletion, type AgentRole, type LlmMessage } from "./agent/llm";
import { getMainWindow, setMainWindow } from "./windows";
import { applyEmulation, getLocationMask, manageSession, parseLocationMask, resetLocationMask, setLocationMask } from "./locationMask";
import { applyNetworkSettings, applyProxy, applyWebRtcPolicy, approvalModeEnvOverride, attachShieldsToGuest, blockedCountFor, getApprovalMode, getSettings, gpcEnabledFor, loadSettings, setShieldsForSite, setupShields, shieldsUpFor, siteOf, startFilterEngine, updateSettings } from "./privacy";
import { AGENT_HOOKS_KEY, AGENT_HOOKS_SWITCH } from "./agent/hooksKey";
import type { AgentApprovalBridge, AgentApprovalRequest, ApprovalDecision } from "./agent/approvalTypes";
import { streamChatReply } from "./chatStream";
import { chatToolsFor, parseChatActiveTab, type ChatActiveTab, type ChatToolContext } from "./chatReadPage";
import { isEvalMode, prepareEvalMode, startEvalMode } from "./evalMode";
import { HistoryStore, isValidSessionId, SessionStore, type SessionStatus, type SessionStoreEvent } from "./sessionStore";
import { chatHistoryFor, chatTurnsSinceAgent, isSessionMode, routeSwitchNotice, withChatMarker, withoutRepeatedTask, withViewMode, type ChatTurn, type SessionMode } from "./sessionMessages";

// Benchmark mode (eval/run.js sets INDUS_EVAL); does nothing otherwise. Must run before app is ready.
prepareEvalMode();

const APP_URL = "http://localhost:5173";

// On Windows, Chromium marks a window hidden once other windows cover it, and a
// hidden window's pages drop native input — so the agent's clicks (sendInputEvent)
// would silently do nothing whenever the user put another app on top.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
// Keep pages' timers and rendering running while the window is in the background.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

const conversantPrompt = readFileSync(path.join(__dirname, "agent/prompts/conversant-system-prompt.md"), "utf-8");

/**
 * Turns a chat request from the UI ({ agentRole, messages, imageUrl? }) into an
 * OpenRouter request body. The conversant gets its system prompt in front.
 */
function chatPayload(payload: any, stream: boolean) {
    const messages: LlmMessage[] = Array.isArray(payload?.messages) ? payload.messages : [];
    return {
        messages: buildMessages(
            payload?.agentRole === "conversant" ? [{ role: "system", content: conversantPrompt }, ...messages] : messages,
            typeof payload?.imageUrl === "string" ? payload.imageUrl : undefined
        ),
        ...(stream ? { stream: true } : {}),
    };
}

async function postChat(agentRole: AgentRole, payload: Record<string, unknown>) {
    const response = await postLlm(agentRole, payload);

    if (!response.ok) {
        return { error: true, status: response.status, text: await response.text() };
    }

    const { reply } = readCompletion(await response.json());
    return { error: false, data: { reply } };
}

const BROWSER_PARTITION = "persist:indus-browser";

// What kind of window a shell (the app UI's webContents) belongs to. The
// renderer reads this once at startup (window:get-config).
type WindowConfig = {
    incognito: boolean;
    // Session partition every <webview> in the window loads pages into.
    partition: string;
    // Page the first tab of a fresh incognito window opens ("Open link in incognito window").
    initialUrl?: string;
};

// shell webContents id -> its window's config
const windowConfigs = new Map<number, WindowConfig>();

// ---- Incognito sessions ----------------------------------------------------
// Like Chrome, all open incognito windows share one in-memory profile: one
// partition for the pages, and a second one for the shell UI itself so its
// localStorage (chats, devtools width) and the favicons it fetches never touch
// the disk either. Partitions without the "persist:" prefix are never written
// to disk. When the last incognito window closes, both are wiped, and the
// generation moves on so the next incognito window starts from new, empty
// sessions.
let incognitoGeneration = 0;
let openIncognitoWindows = 0;
const incognitoWebPartition = () => `indus-incognito-${incognitoGeneration}`;
const incognitoShellPartition = () => `indus-incognito-shell-${incognitoGeneration}`;

async function wipeSession(ses: Electron.Session) {
    await Promise.allSettled([
        ses.clearStorageData(),
        ses.clearCache(),
        ses.clearAuthCache(),
        ses.clearHostResolverCache(),
        ses.closeAllConnections(),
    ]);
}

function endIncognitoSessionIfLast() {
    openIncognitoWindows = Math.max(0, openIncognitoWindows - 1);
    if (openIncognitoWindows > 0) return;
    const sessions = [session.fromPartition(incognitoWebPartition()), session.fromPartition(incognitoShellPartition())];
    incognitoGeneration++;
    resetLocationMask();
    // Incognito sidebar conversations were only ever in memory; forget them too.
    sessionStore.dropIncognito();
    sessions.forEach((ses) => void wipeSession(ses));
}

/** The shell (app UI webContents) that owns `contents`: itself, or the host of a <webview>. */
function shellFor(contents: Electron.WebContents): Electron.WebContents | undefined {
    const shell = contents.hostWebContents ?? contents;
    return windowConfigs.has(shell.id) && !shell.isDestroyed() ? shell : undefined;
}

function configFor(contents: Electron.WebContents): WindowConfig | undefined {
    const shell = shellFor(contents);
    return shell ? windowConfigs.get(shell.id) : undefined;
}

/** The session the window that `sender` belongs to browses in. */
function browsingSessionFor(sender: Electron.WebContents): Electron.Session {
    return session.fromPartition(configFor(sender)?.partition ?? BROWSER_PARTITION);
}

function isHttpUrl(url: unknown): url is string {
    if (typeof url !== "string") return false;
    try {
        const { protocol } = new URL(url);
        return protocol === "http:" || protocol === "https:";
    } catch {
        return false;
    }
}

// webContents ids of <webview>s hosting a docked DevTools frontend. Those get
// a reduced shortcut set (Ctrl+F, Ctrl+R etc. belong to DevTools itself) and
// must not drive page zoom.
const devtoolsHostIds = new Set<number>();
// inspected webContents id -> the DevTools host it has been bound to
const devtoolsHostByTarget = new Map<number, number>();

/** Sends to the app UI of the window that `contents` lives in. */
function sendToShell(contents: Electron.WebContents, channel: string, ...args: unknown[]) {
    shellFor(contents)?.send(channel, ...args);
}

type ShortcutCommand = { name: string; arg?: number; repeatable?: boolean };

function resolveShortcut(input: Electron.Input): ShortcutCommand | null {
    const key = input.key.toLowerCase();
    const ctrl = input.control || input.meta;
    // AltGr arrives as Ctrl+Alt on Windows; those keystrokes are characters, not shortcuts.
    if (ctrl && input.alt) return null;

    if (!ctrl && !input.alt) {
        switch (key) {
        case "f5": return { name: input.shift ? "hard-reload" : "reload" };
        case "f12": return { name: "devtools" };
        case "f6": return { name: "focus-address" };
        case "f3": return { name: input.shift ? "find-prev" : "find-next", repeatable: true };
        case "escape": return { name: "escape" };
        default: return null;
        }
    }

    if (input.alt && !ctrl) {
        if (key === "arrowleft") return { name: "back", repeatable: true };
        if (key === "arrowright") return { name: "forward", repeatable: true };
        if (key === "d") return { name: "focus-address" };
        return null;
    }

    if (/^[1-9]$/.test(key)) return { name: "select-tab", arg: Number(key) };

    switch (key) {
    case "t": return { name: input.shift ? "reopen-closed-tab" : "new-tab" };
    case "w":
    case "f4": return { name: "close-tab" };
    case "r": return { name: input.shift ? "hard-reload" : "reload" };
    case "f5": return { name: "hard-reload" };
    case "=":
    case "+": return { name: "zoom-in", repeatable: true };
    case "-":
    case "_": return { name: "zoom-out", repeatable: true };
    case "0": return { name: "zoom-reset" };
    case "f": return { name: "find" };
    case "g": return { name: input.shift ? "find-prev" : "find-next", repeatable: true };
    case "l": return { name: "focus-address" };
    case "h": return { name: "history" };
    case "n": return input.shift ? { name: "new-incognito-window" } : null;
    case "tab": return { name: input.shift ? "prev-tab" : "next-tab", repeatable: true };
    case "pagedown": return { name: "next-tab", repeatable: true };
    case "pageup": return { name: "prev-tab", repeatable: true };
    case "i":
    case "j":
    case "c": return input.shift ? { name: "devtools", arg: key === "c" ? 1 : 0 } : null;
    case "delete": return input.shift ? { name: "site-data" } : null;
    default: return null;
    }
}

// Shortcuts still honoured while focus is inside a docked DevTools panel.
const DEVTOOLS_HOST_COMMANDS = new Set(["new-tab", "reopen-closed-tab", "close-tab", "devtools", "next-tab", "prev-tab", "select-tab", "focus-address", "new-incognito-window"]);

function attachShortcutHandler(contents: Electron.WebContents) {
  contents.on("before-input-event", function (event, input) {
        // before-input-event fires for keyDown AND keyUp. Acting on both made
        // every shortcut run twice (Ctrl+T opened two tabs, Ctrl+W closed two).
        if (input.type !== "keyDown") return;

        const command = resolveShortcut(input);
        if (!command) return;
        if (devtoolsHostIds.has(contents.id) && !DEVTOOLS_HOST_COMMANDS.has(command.name)) return;

        // Escape must still reach the page (dialogs, video players, ...).
        if (command.name !== "escape") event.preventDefault();
        if (input.isAutoRepeat && !command.repeatable) return;

        if (command.name === "new-incognito-window") {
            createWindow({ incognito: true });
            return;
        }
        sendToShell(contents, "browser:command", command.name, command.arg);
  });
}


const downloadSessions = new WeakSet<Electron.Session>();

// Pages download through their window's browsing partition (persist:indus-browser,
// or an incognito one), not the shell's own session.
function setupDownloads(downloadSession: Electron.Session) {
    if (downloadSessions.has(downloadSession)) return;
    downloadSessions.add(downloadSession);
    downloadSession.on("will-download", (_event, item, initiator) => {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        // Report to the window the download started in, captured now: the tab may close mid-download.
        const shell = initiator ? shellFor(initiator) : undefined;
        const send = (channel: string, info: unknown) => {
            if (shell && !shell.isDestroyed()) shell.send(channel, info);
        };
        send("browser:download-started", { id, filename: item.getFilename() });

        item.on("updated", (_updatedEvent, state) => {
            if (state !== "progressing" || item.isPaused()) return;
            const total = item.getTotalBytes();
            const percent = total > 0 ? Math.round((item.getReceivedBytes() / total) * 100) : null;
            send("browser:download-progress", { id, percent });
        });

        item.once("done", (_doneEvent, state) => {
            send("browser:download-done", {
                id,
                success: state === "completed",
                path: item.getSavePath(),
            });
        });
    });
}

function createWindow(opts: { incognito?: boolean; initialUrl?: string } = {}) {
    const incognito = Boolean(opts.incognito);
    const config: WindowConfig = incognito
        ? { incognito, partition: incognitoWebPartition(), initialUrl: isHttpUrl(opts.initialUrl) ? opts.initialUrl : undefined }
        : { incognito, partition: BROWSER_PARTITION };

    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        titleBarStyle: "hidden",
        icon: path.join(__dirname, "../renderer/src/assets/logos/Favicon.png"),
        backgroundColor: incognito ? "#16131c" : "#111111",

        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: true,
            // Without this, Chromium throttles timers for occluded/minimized
            // windows, which can starve the Vite HMR websocket's heartbeat and
            // trigger a full page reload once the window regains focus.
            backgroundThrottling: false,
            // An incognito window's own UI runs in-memory too (see incognitoShellPartition).
            ...(incognito ? { partition: incognitoShellPartition() } : {}),
        }
    });

    // Registered before loadURL: the preload asks for it synchronously.
    const shellId = win.webContents.id;
    windowConfigs.set(shellId, config);
    setupDownloads(session.fromPartition(config.partition));
    setupShields(session.fromPartition(config.partition));
    if (incognito) {
        manageSession(session.fromPartition(config.partition));
        openIncognitoWindows++;
    } else {
        setMainWindow(win);
    }
    win.on("closed", () => {
        windowConfigs.delete(shellId);
        if (incognito) endIncognitoSessionIfLast();
        else {
            setMainWindow(null);
            // Nobody is left to answer the agents' cards.
            for (const slot of agentSlots.values()) clearPendingApprovals(slot);
        }
    });

    attachShortcutHandler(win.webContents);

    // Native pinch-to-zoom scales the whole compositor surface of the
    // window it's enabled on — for a <webview> guest that means the host
    // chrome (tabs, toolbar) gets visually stretched right along with the
    // page, since the guest is just an embedded layer in the host's
    // compositor. So native visual zoom is left disabled everywhere, and
    // zoom is instead driven by the 'zoom-changed' event below, which fires
    // per-webContents (keyboard, ctrl+wheel, or trackpad pinch) and lets us
    // apply a plain layout zoom (setZoomLevel) to just the webview guest.
    win.webContents.setVisualZoomLevelLimits(1, 1);

    win.removeMenu();


    win.loadURL(APP_URL);

    // The app shell itself must never navigate away from its own UI — a plain
    // <a href> rendered in the renderer (e.g. a link in an agent chat reply)
    // would otherwise navigate win.webContents in place and wipe out the
    // entire toolbar/tab UI. Redirect any such navigation into a new tab.
    win.webContents.on("will-navigate", (event, url) => {
        if (url === APP_URL || url.startsWith(`${APP_URL}/`)) return;
        event.preventDefault();
        win.webContents.send("browser:open-url-in-new-tab", url);
    });

    win.webContents.setWindowOpenHandler((details) => {
        win.webContents.send("browser:open-url-in-new-tab", details.url);
        return { action: "deny" };
    });

    // Every <webview> guest gets our own small preload (pinch-zoom panning).
    // Set here rather than as a <webview preload> attribute so pages can't swap it.
    win.webContents.on("will-attach-webview", (_event, webPreferences, params) => {
        webPreferences.preload = path.join(__dirname, "guestPreload.js");
        // The random key the agent's page hooks are stored under (agent/hooksKey.ts).
        webPreferences.additionalArguments = [...(webPreferences.additionalArguments ?? []), `${AGENT_HOOKS_SWITCH}${AGENT_HOOKS_KEY}`];
        webPreferences.contextIsolation = true;
        webPreferences.nodeIntegration = false;
        // Despite the name, this only makes the preload run in subframes too (Node stays
        // off): the agent's click-listener hooks must be in cross-origin iframes as well.
        webPreferences.nodeIntegrationInSubFrames = true;
        // The agent keeps working while the window is in the background; don't let
        // Chromium throttle the page it's driving.
        webPreferences.backgroundThrottling = false;
        // Main decides where an incognito window's pages live, not the <webview>
        // attribute: every guest (pages and DevTools hosts alike) is forced into
        // the in-memory incognito partition.
        if (incognito) {
            webPreferences.partition = config.partition;
            params.partition = config.partition;
        }
    });

    // Last line of defence: a guest that somehow still landed in an on-disk
    // session never gets to load anything in an incognito window.
    win.webContents.on("did-attach-webview", (_event, guest) => {
        if (incognito && guest.session.isPersistent()) {
            console.error("[Incognito] Destroying a <webview> attached to a persistent session.");
            guest.close();
        }
    });

    // The custom title bar swaps its maximize/restore glyph off this.
    const sendMaximized = () => win.webContents.send("window:maximized", win.isMaximized());
    win.on("maximize", sendMaximized);
    win.on("unmaximize", sendMaximized);
    win.on("blur", () => win.webContents.send("window:blur"));
}

// Registered once for the whole app. Guests report to the window hosting them
// (sendToShell), looked up when each event fires.
app.on("web-contents-created", function (_event, contents) {
    // Shells (a window's own UI) are set up in createWindow.
    if (contents.getType() === "window") return;
    attachShortcutHandler(contents);

    // Keep native page-scale zoom off (see the note in createWindow) and instead
    // forward zoom requests (trackpad pinch, ctrl+wheel) to the
    // renderer, which applies a CSS transform: scale() to just this
    // webview's DOM element — a smooth image-like scale, not a layout
    // recalculation, and scoped only to the page content.
    if (contents.getType() === "webview") {
        attachShieldsToGuest(contents);
        void applyEmulation(contents);
        // The limits are reset on navigation, so re-apply them each time
        // or native pinch can shrink the page below 100%.
        const lockVisualZoom = () => contents.setVisualZoomLevelLimits(1, 1);
        lockVisualZoom();
        contents.on("did-start-navigation", lockVisualZoom);
        contents.on("did-navigate", lockVisualZoom);
        contents.on("did-navigate-in-page", lockVisualZoom);
        contents.on("dom-ready", lockVisualZoom);
        // Tell the renderer whether each main-frame commit replaced the current
        // entry (location.replace, replaceState, client-side redirect) or added
        // one, judged from Chromium's own history; the tab's history list mirrors it.
        let lastNav = { length: -1, index: -1 };
        const reportCommit = (url: string, inPlace: boolean) => {
            const history = contents.navigationHistory;
            const length = history.length();
            const index = history.getActiveIndex();
            const replaced = length === lastNav.length && index === lastNav.index;
            lastNav = { length, index };
            sendToShell(contents, "browser:nav-commit", { webContentsId: contents.id, url, inPlace, replaced });
        };
        contents.on("did-navigate", (_event, url) => reportCommit(url, false));
        contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
            if (isMainFrame) reportCommit(url, true);
        });
        // Last pointer position in the guest's own (untransformed) coordinates,
        // used as the anchor point for pinch-zoom.
        let lastPoint: { x: number; y: number } | undefined;
        contents.on("input-event", (_event, input) => {
            const mouse = input as Electron.MouseInputEvent;
            if (typeof mouse.x === "number" && typeof mouse.y === "number") {
                lastPoint = { x: mouse.x, y: mouse.y };
            }
        });
        // A new page starts with a fresh guest preload; tell it if we're still zoomed.
        contents.on("dom-ready", () => {
            if (pinchZoomedIds.has(contents.id)) contents.send("pinch:zoomed", true);
        });
        contents.once("destroyed", () => pinchZoomedIds.delete(contents.id));
        contents.on("zoom-changed", (_event, zoomDirection) => {
            if (devtoolsHostIds.has(contents.id)) return;
            sendToShell(contents, "browser:pinch-zoom", zoomDirection, lastPoint);
        });
        contents.on("audio-state-changed", (event) => {
            sendToShell(contents, "browser:audio-state", { webContentsId: contents.id, audible: event.audible });
        });
    }

    // Intercept new-window requests from webview guests (target="_blank", window.open)
    // and route them to the renderer to open in a new tab instead of a new BrowserWindow.
    // Ctrl/middle-click arrive as "background-tab" and, like Chrome, must not steal focus.
    contents.setWindowOpenHandler((details) => {
        sendToShell(contents, "browser:open-url-in-new-tab", details.url, {
            disposition: details.disposition,
            openerId: contents.id,
        });
        return { action: "deny" };
    });
});


// Guests currently pinch-zoomed by the renderer (a CSS scale on the <webview>).
// Their guest preload (guestPreload.ts) turns two-finger/wheel scrolling into
// pan deltas while zoomed, which are relayed to the host renderer here.
const pinchZoomedIds = new Set<number>();

ipcMain.on("browser:set-pinch-zoomed", (_event, webContentsId: number, zoomed: boolean) => {
    const contents = webContents.fromId(webContentsId);
    if (!contents || contents.getType() !== "webview") return;
    if (zoomed) pinchZoomedIds.add(webContentsId);
    else pinchZoomedIds.delete(webContentsId);
    contents.send("pinch:zoomed", zoomed);
});

ipcMain.on("pinch:pan", (event, dx: number, dy: number) => {
    const guest = event.sender;
    if (guest.getType() !== "webview" || !pinchZoomedIds.has(guest.id)) return;
    guest.hostWebContents?.send("browser:pinch-pan", { webContentsId: guest.id, dx, dy });
});

ipcMain.handle('ping', async () => {
    return 'pong';
});

ipcMain.on('minimize-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.minimize();
});

ipcMain.on('maximize-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
        if (win.isMaximized()) {
            win.unmaximize();
        } else {
            win.maximize();
        }
    }
});

ipcMain.on('close-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.close();
});

ipcMain.handle('window:is-maximized', (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
});

ipcMain.on('clipboard:write-text', (_event, text: string) => {
    if (typeof text === "string") clipboard.writeText(text);
});

// ---- Docked DevTools -------------------------------------------------------
// The renderer mounts a dedicated <webview> next to the page and hands us both
// webContents ids; DevTools for that one page then renders inside it instead
// of a separate window (Electron's documented setDevToolsWebContents flow).
// A host is bound once per tab and reused on reopen: rebinding to a fresh,
// un-navigated host each time would leave the old pointer dangling.

// A frontend that has just been attached to a fresh host loads with empty
// panels (nothing in Elements/Console/Sources) until DevTools is closed and
// opened once more, so the first open of each host is "primed" with one quiet
// close/reopen cycle once the frontend has loaded.
const primedDevtoolsHosts = new Set<number>();
const quietDevtoolsClose = new Set<number>();

ipcMain.on('devtools:open', (_event, targetId: number, hostId: number, inspectAt?: { x: number; y: number }) => {
    const target = webContents.fromId(targetId);
    const host = webContents.fromId(hostId);
    if (!target || !host || target.isDestroyed() || host.isDestroyed()) return;

    const inspect = () => {
        if (inspectAt && !target.isDestroyed()) target.inspectElement(Math.round(inspectAt.x), Math.round(inspectAt.y));
    };

    // isDevToolsOpened() only reports Electron-managed DevTools windows and is
    // always false for an external host like ours, so it isn't consulted here.
    // openDevTools() is a no-op while the frontend is already attached.
    if (devtoolsHostByTarget.get(targetId) !== hostId) {
        target.closeDevTools();
        devtoolsHostIds.add(hostId);
        devtoolsHostByTarget.set(targetId, hostId);
        target.setDevToolsWebContents(host);
        target.on("devtools-closed", () => {
            if (quietDevtoolsClose.delete(targetId)) return;
            sendToShell(target, "devtools:closed", targetId);
        });
        target.once("destroyed", () => {
            devtoolsHostByTarget.delete(targetId);
            devtoolsHostIds.delete(hostId);
            primedDevtoolsHosts.delete(hostId);
        });
    }

    target.openDevTools();

    if (!primedDevtoolsHosts.has(hostId)) {
        primedDevtoolsHosts.add(hostId);
        const prime = () => {
            if (target.isDestroyed() || host.isDestroyed()) return;
            setTimeout(() => {
                if (target.isDestroyed()) return;
                quietDevtoolsClose.add(targetId);
                target.closeDevTools();
                target.openDevTools();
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
});

ipcMain.on('devtools:close', (_event, targetId: number) => {
    const target = webContents.fromId(targetId);
    if (target && !target.isDestroyed()) target.closeDevTools();
});

// ---- Cookies & site data ---------------------------------------------------

function cookieUrl(cookie: { domain?: string; path?: string; secure?: boolean }) {
    const host = (cookie.domain ?? "").replace(/^\./, "");
    return `${cookie.secure ? "https" : "http"}://${host}${cookie.path || "/"}`;
}

function cookieMatchesSite(cookieDomain: string | undefined, site: string) {
    const domain = (cookieDomain ?? "").replace(/^\./, "").toLowerCase();
    const target = site.replace(/^\./, "").toLowerCase();
    return domain === target || domain.endsWith(`.${target}`) || target.endsWith(`.${domain}`);
}

// Each window's cookie UI manages its own window's browsing session, so an
// incognito window only ever sees (and clears) its in-memory cookies.
ipcMain.handle('cookies:get-all', async (event) => {
    return browsingSessionFor(event.sender).cookies.get({});
});

ipcMain.handle('cookies:count-for-url', async (event, url: string) => {
    try {
        const cookies = await browsingSessionFor(event.sender).cookies.get({ url });
        return cookies.length;
    } catch {
        return 0;
    }
});

ipcMain.handle('cookies:remove', async (event, cookie: { domain?: string; path?: string; secure?: boolean; name: string }) => {
    const ses = browsingSessionFor(event.sender);
    await ses.cookies.remove(cookieUrl(cookie), cookie.name);
    await ses.cookies.flushStore();
});

ipcMain.handle('cookies:clear-site', async (event, site: string) => {
    const ses = browsingSessionFor(event.sender);
    const cookies = await ses.cookies.get({});
    await Promise.all(
        cookies
            .filter((c) => cookieMatchesSite(c.domain, site))
            .map((c) => ses.cookies.remove(cookieUrl(c), c.name))
    );
    const host = site.replace(/^\./, "");
    const storages: Electron.ClearStorageDataOptions["storages"] = ["localstorage", "indexdb", "serviceworkers", "cachestorage", "filesystem", "websql"];
    for (const origin of [`https://${host}`, `http://${host}`, `https://www.${host}`]) {
        await ses.clearStorageData({ origin, storages });
    }
    await ses.cookies.flushStore();
});

ipcMain.handle('cookies:clear-all', async (event) => {
    const ses = browsingSessionFor(event.sender);
    await ses.clearStorageData();
    await ses.cookies.flushStore();
});

app.whenReady().then(() => {
    loadSettings();
    applyNetworkSettings();
    startFilterEngine();
    openStores();
    createWindow();
    startEvalMode({
        runAgent,
        stopAgent: (sessionId) => {
            const slot = agentSlots.get(sessionId);
            if (!slot) return;
            if (slot.currentRun) slot.stopRequested = true;
            slot.runtime.setStopped(true);
            slot.runtime.setPaused(false);
        },
        callAgentTabs,
        partition: BROWSER_PARTITION,
    });
});

// ---- Settings & Shields ----------------------------------------------------

function broadcastSettings() {
    for (const id of windowConfigs.keys()) webContents.fromId(id)?.send("settings:changed", getSettings());
}

ipcMain.handle('settings:get', () => getSettings());

ipcMain.handle('settings:update', (_event, patch: unknown) => {
    const next = updateSettings(patch);
    broadcastSettings();
    return next;
});

// Set when INDUS_APPROVAL_MODE overrides the Approval mode setting for this launch (the UI says so).
ipcMain.handle('approval-mode:env-override', () => approvalModeEnvOverride());

// "Hide my location" (incognito only; see locationMask.ts).
ipcMain.handle('location-mask:get', () => getLocationMask());

ipcMain.handle('location-mask:set', (event, patch: unknown) => {
    if (!configFor(event.sender)?.incognito) return getLocationMask();
    setLocationMask(parseLocationMask(patch));
    const incognitoShells = [...windowConfigs].filter(([, config]) => config.incognito);
    for (const [, config] of incognitoShells) applyProxy(session.fromPartition(config.partition));
    applyWebRtcPolicy();
    for (const contents of webContents.getAllWebContents()) {
        if (contents.getType() === "webview") void applyEmulation(contents);
    }
    for (const [id] of incognitoShells) webContents.fromId(id)?.send("location-mask:changed", getLocationMask());
    return getLocationMask();
});

ipcMain.handle('shields:get-tab-state', (_event, webContentsId: number) => {
    const guest = webContents.fromId(webContentsId);
    if (!guest || guest.getType() !== "webview") return null;
    let host = "";
    try { host = new URL(guest.getURL()).hostname; } catch { /* not a web page */ }
    const site = siteOf(host);
    return { site, shieldsUp: shieldsUpFor(site), blocked: blockedCountFor(webContentsId) };
});

ipcMain.handle('shields:set-site', (_event, site: string, up: boolean) => {
    if (typeof site !== "string") return getSettings();
    const next = setShieldsForSite(site, Boolean(up));
    broadcastSettings();
    return next;
});

// Asked synchronously by every page's guest preload before page scripts run.
ipcMain.on('shields:page-flags', (event, url: string) => {
    event.returnValue = { gpc: event.sender.getType() === "webview" && typeof url === "string" && gpcEnabledFor(url) };
});

// Read synchronously by the preload, before the UI first renders.
ipcMain.on('window:get-config', (event) => {
    const config = windowConfigs.get(event.sender.id);
    event.returnValue = config
        ? { incognito: config.incognito, partition: config.partition, initialUrl: config.initialUrl }
        : { incognito: false, partition: BROWSER_PARTITION };
});

ipcMain.on('window:new-incognito', (_event, url?: string) => {
    createWindow({ incognito: true, initialUrl: url });
});

ipcMain.on('show-item-in-folder', (_event, filePath: string) => {
    shell.showItemInFolder(filePath);
});

// Stop / pause / resume act on one conversation's agent; the others keep going.
ipcMain.on('agent:stop', (_event, sessionId: string) => {
    stopAgentRun(sessionId);
});

ipcMain.on('agent:pause', (_event, sessionId: string) => {
    const slot = agentSlots.get(sessionId);
    if (!slot?.currentRun) return;
    slot.runtime.setPaused(true);
    setSessionStatus(sessionId, "paused");
});

// Resume: unpauses a paused run, or continues a run that ended resumable (an error, the step
// budget, a stuck loop, the app closing mid-run; announced with `agent:resumable`) on the same
// transcript (PLAN.md 2.7). After a restart the transcript comes back from the SessionStore.
ipcMain.on('agent:resume', (event, sessionId: string) => {
    const slot = agentSlots.get(sessionId);
    if (slot?.currentRun) {
        slot.runtime.setPaused(false);
        setSessionStatus(sessionId, "running");
        return;
    }
    if (configFor(event.sender)?.incognito) return;
    if (slot?.resumable || sessionStore.info(sessionId)?.resumable) void resumeAgent(sessionId);
});

ipcMain.handle('chat-request', async (_event, payload) => {
    try {
        return await postChat(payload?.agentRole, chatPayload(payload, false));
    } catch (error: any) {
        return { error: true, status: 0, text: error.message };
    }
});

// Chat Allow/Deny cards (read_page), by chat request: requestId -> card id -> answer.
const pendingChatApprovals = new Map<string, Map<string, (decision: ApprovalDecision) => void>>();

ipcMain.on('chat:approval-response', (_event, requestId: string, id: string, decision: ApprovalDecision) => {
    pendingChatApprovals.get(requestId)?.get(id)?.(decision === "allow" ? "allow" : "deny");
});

/**
 * Streams a chat reply for the full-page Chat tab (chatStream.ts runs the model and its
 * tools). Only text is streamed to the UI. A run_browser_task call is passed to the tab
 * (`chat-stream-task-<id>`), which hands it to the sidebar's agent; the reply ends there.
 * The sidebar's own conversations use runSessionChat.
 */
ipcMain.on('chat-request-stream', async (event, { requestId, payload }) => {
    const chunkChannel = `chat-stream-chunk-${requestId}`;
    const doneChannel = `chat-stream-done-${requestId}`;
    const sender = event.sender;
    const send = (channel: string, ...args: unknown[]) => {
        if (!sender.isDestroyed()) sender.send(channel, ...args);
    };

    const activeTab = parseChatActiveTab(payload?.activeTab);
    const incognito = !!configFor(sender)?.incognito;
    // The agent drives the regular window only.
    const browserTask = payload?.browserTask === true && !incognito;
    const tools = payload?.agentRole === "conversant" ? chatToolsFor(activeTab, { browserTask }) : [];
    const approvals = new Map<string, (decision: ApprovalDecision) => void>();
    pendingChatApprovals.set(requestId, approvals);
    const denyAll = () => { for (const answer of [...approvals.values()]) answer("deny"); };
    sender.once("destroyed", denyAll);
    const ctx: ChatToolContext = {
        shell: sender,
        activeTab,
        incognito,
        mode: getApprovalMode(),
        ...(browserTask ? {
            startBrowserTask: (task: string) => {
                send(`chat-stream-task-${requestId}`, task);
                return "The browser agent has started on this task in the sidebar and will report back there.";
            },
        } : {}),
        requestApproval: (request) => new Promise<ApprovalDecision>((resolve) => {
            if (sender.isDestroyed()) return resolve("deny");
            approvals.set(request.id, (decision) => {
                if (!approvals.delete(request.id)) return;
                send("chat:approval-cleared", requestId, request.id);
                resolve(decision);
            });
            send("chat:approval-request", requestId, request);
        }),
    };

    try {
        const result = await streamChatReply({
            role: payload?.agentRole,
            body: chatPayload(payload, true),
            tools,
            ctx,
            onDelta: (delta) => send(chunkChannel, delta),
            stillWanted: () => !sender.isDestroyed(),
        });
        if (sender.isDestroyed()) return;
        send(doneChannel, result.error ? { error: true, status: result.status, text: result.text } : { error: false });
    } catch (error: any) {
        send(doneChannel, { error: true, status: 0, text: error.message });
    } finally {
        denyAll();
        pendingChatApprovals.delete(requestId);
        if (!sender.isDestroyed()) sender.removeListener("destroyed", denyAll);
    }
});

// The backend's `decider` role is Jev, a structured decision model (not an
// LLM): it takes state + typed questions and returns typed answers with
// probabilities, never prose. It routes the New Tab search box between web search
// and chat; whether a chat message is a browser task is the chat model's own call
// (run_browser_task, chatBrowserTask.ts).
const ROUTING_QUESTION = JSON.parse(readFileSync(path.join(__dirname, "agent/prompts/jev/routing-question.json"), "utf-8"));

async function askJev(state: Record<string, unknown>, questions: Record<string, unknown>): Promise<{ error: boolean; status?: number; text?: string; answers?: any }> {
    try {
        return { error: false, answers: await askDecider(state, questions) };
    } catch (error) {
        if (error instanceof LlmEndpointError) return { error: true, status: error.status, text: error.body };
        throw error;
    }
}

ipcMain.handle('search-route-request', async (_event, text: string) => {
    try {
        const result = await askJev({ search_box_text: text }, { routing: ROUTING_QUESTION });
        if (result.error) return result;
        const choice = result.answers?.routing?.choice;
        return { error: false, data: { routing: choice === "web-search" ? "web-search" : "ai-chat" } };
    } catch (error: any) {
        return { error: true, status: 0, text: error.message };
    }
});

// Names an agent session from its first task, using the backend's dedicated titler role.
const SESSION_TITLE_PROMPT = readFileSync(path.join(__dirname, "agent/prompts/session-title-prompt.md"), "utf-8").trim();

/** A short title for a conversation from its first message (the titler role); null if none came back. */
async function generateSessionTitle(text: string): Promise<string | null> {
    try {
        // Titles are plain text (no JSON mode) and need little thinking, so keep it fast and cheap.
        const result = await postChat("titler", {
            messages: buildMessages([
                { role: "system", content: SESSION_TITLE_PROMPT },
                { role: "user", content: String(text).slice(0, 500) }
            ]),
            reasoning: { effort: "low" },
            max_tokens: 300,
        });
        if (result.error) return null;
        const reply = (result.data as any)?.reply;
        const title = (typeof reply === "string" ? reply : "")
            .split("\n")[0]
            .replace(/^["'\s]+|["'.\s]+$/g, "")
            .slice(0, 60);
        return title || null;
    } catch {
        return null;
    }
}

// ---- Agents -------------------------------------------------------------------
// One agent per sidebar conversation. Each has its own runtime and its own tab, so
// several can run at once; every event it sends is tagged with its conversation.
type AgentSlot = {
    runtime: AgentRuntime;
    /** The run in progress (or still winding down after Stop), if any. */
    currentRun: Promise<void> | null;
    /** Set by Stop. The stop handler already tells the UI the run is done, so the stopped
     * run must not send its own late `agent:done` — by then a new run may have started. */
    stopRequested: boolean;
    /** Allow/Deny and takeover cards waiting for the user (see makeApprovalBridge). */
    pendingApprovals: Map<string, PendingApproval>;
    /** The last run ended resumable: `agent:resume` continues its transcript. */
    resumable: boolean;
};
const agentSlots = new Map<string, AgentSlot>();

// ---- Approval gate and takeover (PLAN.md 1.2; contract in agent/approvalTypes.ts) ----
type PendingApproval = {
    kind: AgentApprovalRequest["kind"];
    /** Ends the request: an action resolves with `decision` ("deny" if none given), a takeover resolves. */
    finish: (decision?: ApprovalDecision) => void;
};

/**
 * The agent's way to ask the user: shows a card in the sidebar conversation `sessionId`
 * (`agent:approval-request`) and waits for its answer. Stop (the abort signal), the end of
 * the run and a closed window all end the wait; an unanswered action is then denied.
 * Every request that ends sends `agent:approval-cleared` so the card goes away.
 */
function makeApprovalBridge(sessionId: string, pending: Map<string, PendingApproval>): AgentApprovalBridge {
    function ask(request: AgentApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> {
        return new Promise((resolve) => {
            const win = getMainWindow();
            if (!win || win.isDestroyed() || signal.aborted) return resolve("deny");
            const id = request.id;
            pending.get(id)?.finish("deny");
            const onAbort = () => finish("deny");
            const finish = (decision: ApprovalDecision = "deny") => {
                if (pending.get(id)?.finish !== finish) return;
                pending.delete(id);
                signal.removeEventListener("abort", onAbort);
                const current = getMainWindow();
                if (current && !current.isDestroyed()) current.webContents.send("agent:approval-cleared", sessionId, id);
                resolve(decision);
            };
            pending.set(id, { kind: request.kind, finish });
            signal.addEventListener("abort", onAbort, { once: true });
            win.webContents.send("agent:approval-request", sessionId, request);
            // Benchmark runs have nobody to click: approve at once. The request was still sent,
            // so eval mode records it (how often the gate fired, PLAN.md 2.10).
            if (isEvalMode()) finish("allow");
        });
    }
    return {
        mode: () => getApprovalMode(),
        requestApproval: (request, signal) => ask(request, signal),
        requestTakeover: async (request, signal) => { await ask(request, signal); },
    };
}

/** Ends every card the slot's agent is waiting on (Stop, run ended, window closed). */
function clearPendingApprovals(slot: AgentSlot) {
    for (const entry of [...slot.pendingApprovals.values()]) entry.finish("deny");
}

/** Only the main window's UI may answer the agent's cards. */
function isMainShell(sender: Electron.WebContents) {
    const win = getMainWindow();
    return !!win && !win.isDestroyed() && win.webContents.id === sender.id;
}

ipcMain.on('agent:approval-response', (event, sessionId: string, id: string, decision: ApprovalDecision) => {
    if (!isMainShell(event.sender)) return;
    const entry = agentSlots.get(sessionId)?.pendingApprovals.get(id);
    if (entry?.kind !== "action") return;
    entry.finish(decision === "allow" ? "allow" : "deny");
});

ipcMain.on('agent:takeover-done', (event, sessionId: string, id: string) => {
    if (!isMainShell(event.sender)) return;
    const entry = agentSlots.get(sessionId)?.pendingApprovals.get(id);
    if (entry?.kind !== "takeover") return;
    entry.finish();
});

/** Calls the UI's agent-tab API (window.__agentTabs, see App.tsx). */
async function callAgentTabs<T>(method: string, ...args: unknown[]): Promise<T | null> {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return null;
    const call = `window.__agentTabs ? window.__agentTabs.${method}(${args.map(a => JSON.stringify(a)).join(", ")}) : null`;
    return win.webContents.executeJavaScript(call).catch((error) => {
        console.warn(`[Agent] __agentTabs.${method} failed:`, error);
        return null;
    });
}

function agentSlotFor(sessionId: string): AgentSlot {
    const existing = agentSlots.get(sessionId);
    if (existing) return existing;
    const pendingApprovals = new Map<string, PendingApproval>();
    const approvals = makeApprovalBridge(sessionId, pendingApprovals);
    // A sidebar conversation's transcript lives in the SessionStore (restored after a restart);
    // the benchmark's runs have no session and keep theirs in memory.
    const transcript = sessionStore.has(sessionId) ? sessionStore.transcript(sessionId) : null;
    const runtime = createAgentRuntime({
        approvals,
        emit: (channel, payload) => agentEvent(sessionId, channel, payload),
        ...(transcript ? { transcript, onTranscriptChange: (t) => sessionStore.transcriptChanged(sessionId, t) } : {}),
        tabs: {
            surface: () => callAgentTabs<AgentTabSurface>("surface", sessionId),
            openTab: async (url) => { await callAgentTabs("openTab", sessionId, url); },
            navigate: async (url) => { await callAgentTabs("navigate", sessionId, url); },
            switchToTab: async (url) => (await callAgentTabs<boolean>("switchToTab", sessionId, url)) === true,
            listTabs: async () => (await callAgentTabs<AgentTabInfo[]>("listTabs", sessionId)) ?? [],
        },
    });
    const slot: AgentSlot = { runtime, currentRun: null, stopRequested: false, pendingApprovals, resumable: sessionStore.info(sessionId)?.resumable ?? false };
    agentSlots.set(sessionId, slot);
    return slot;
}

async function runAgent(request: AgentRunRequest) {
    const slot = agentSlotFor(request.sessionId);
    const chatContext = sanitizeChatContext(request.chatContext);
    await runInSlot(slot, request.sessionId, () => slot.runtime.run(request.text, chatContext.length > 0 ? { chatContext } : {}));
}

/** Continues the conversation's transcript after a run that ended resumable (no new message). */
async function resumeAgent(sessionId: string) {
    const known = agentSlots.get(sessionId);
    if (!known?.resumable && !sessionStore.hasTranscript(sessionId)) return;
    const slot = known ?? agentSlotFor(sessionId);
    // A run the app was closed in the middle of: this runtime doesn't know how it ended.
    const reason = sessionStore.info(sessionId)?.status === "interrupted" ? "because the app was closed while it was running" : undefined;
    await runInSlot(slot, sessionId, () => slot.runtime.resume(reason ? { reason } : {}));
}

/** Runs `start` as the slot's run, after any run still in progress (or winding down after Stop). */
async function runInSlot(slot: AgentSlot, sessionId: string, start: () => Promise<AgentRunResult>) {
    // A message sent right after Stop must not be dropped: wait for this conversation's
    // stopped run (or any run still in progress) to finish, then start this one.
    while (slot.currentRun) {
        await slot.currentRun.catch(() => {});
    }
    const run = runAgentOnce(slot, sessionId, start);
    slot.currentRun = run;
    try {
        await run;
    } finally {
        if (slot.currentRun === run) slot.currentRun = null;
    }
}

/**
 * One run. There is no whole-run retry: LLM requests retry inside postLlm (PLAN.md 2.7). A run
 * that ends with an error (or out of budget, or stuck) keeps its transcript and is announced
 * as resumable (`agent:resumable`), so the sidebar's Resume button continues it.
 */
async function runAgentOnce(slot: AgentSlot, sessionId: string, start: () => Promise<AgentRunResult>) {
    const { runtime } = slot;
    // New run starts fresh; stop/pause are per-run controls.
    slot.stopRequested = false;
    runtime.setStopped(false);
    runtime.setPaused(false);
    const send = (channel: string, payload: unknown) => agentEvent(sessionId, channel, payload);
    const setResumable = (value: boolean) => {
        if (slot.resumable === value) return;
        slot.resumable = value;
        send('agent:resumable', value);
    };
    setResumable(false);
    setSessionStatus(sessionId, "running");

    try {
        const result = await start();
        if (result.status === "failed") {
            send('agent:warn', `The agent stopped because of an error: ${result.error ?? "unknown error"}. Press Resume to continue where it left off.`);
        }
        if (result.resumable && !slot.stopRequested) setResumable(true);
        if (!slot.stopRequested) {
            setSessionStatus(sessionId, result.status);
            send('agent:done', result.answer || '');
        }
    } catch (error) {
        // Not a run failure (those come back as a result): e.g. a run was already in progress.
        console.error("[Agent] Could not run:", error);
        send('agent:warn', `The agent could not start: ${error instanceof Error ? error.message : String(error)}`);
        if (!slot.stopRequested) {
            setSessionStatus(sessionId, "failed");
            send('agent:done', '');
        }
    } finally {
        // Nothing is waiting on a card once the run is over.
        clearPendingApprovals(slot);
        slot.stopRequested = false;
    }
}

/** Stops a conversation's agent (Stop button, deleting the conversation, the benchmark). */
function stopAgentRun(sessionId: string, opts: { announce?: boolean } = {}) {
    const slot = agentSlots.get(sessionId);
    if (!slot) return;
    const wasRunning = !!slot.currentRun;
    if (wasRunning) slot.stopRequested = true;
    slot.runtime.setStopped(true);
    slot.runtime.setPaused(false);
    // A card the user hasn't answered yet ends with the run: an action counts as denied.
    clearPendingApprovals(slot);
    if (opts.announce === false) return;
    if (wasRunning) setSessionStatus(sessionId, "stopped");
    agentEvent(sessionId, 'agent:done', '');
}

// ---- Sidebar sessions (PLAN.md 3.5) ---------------------------------------------
// Main owns the sidebar's conversations (SessionStore): their displayed messages, the agent's
// transcript, notes, checklist, status and title. The UI asks for the list and one session's
// view, sends intents (send a message, hand a task to the agent, rename, delete; stop / pause /
// resume above) and gets updates as events:
//   sessions:summary (summary)            a session was created or one of its list fields changed
//   sessions:removed (id)
//   sessions:messages (id, from, msgs)    its messages from index `from` on are now `msgs`
//   sessions:detail (id, {notes, checklist})
//   sessions:stream (id, delta | null)    a chat reply being written (null: it ended)
//   sessions:chat-approval (id, request) / sessions:chat-approval-cleared (id, cardId)
// Transcripts never leave main. Incognito windows have their own sessions, kept in memory only.

let sessionStore: SessionStore;
let historyStore: HistoryStore;

/** Opens the stores in userData. The benchmark's runs write nothing (they have no sidebar sessions anyway). */
function openStores() {
    const persist = !isEvalMode();
    const userData = app.getPath("userData");
    sessionStore = new SessionStore({ dir: persist ? path.join(userData, "sessions") : null, onEvent: sendSessionEvent });
    historyStore = new HistoryStore({ file: persist ? path.join(userData, "history.json") : null });
    try {
        sessionStore.load();
        historyStore.load();
    } catch (error) {
        console.error("[Sessions] Could not load the saved sessions:", error);
    }
}

// Pending writes go to disk before the app quits.
let storesFlushed = false;
app.on("before-quit", (event) => {
    if (storesFlushed || !sessionStore) return;
    event.preventDefault();
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3000));
    void Promise.race([Promise.all([sessionStore.flush(), historyStore.flush()]), timeout]).finally(() => {
        storesFlushed = true;
        app.quit();
    });
});

/** The app UIs of the regular (or the incognito) windows. */
function shellsOfKind(incognito: boolean): Electron.WebContents[] {
    const out: Electron.WebContents[] = [];
    for (const [id, config] of windowConfigs) {
        if (config.incognito !== incognito) continue;
        const contents = webContents.fromId(id);
        if (contents && !contents.isDestroyed()) out.push(contents);
    }
    return out;
}

function sendSessionEvent(event: SessionStoreEvent) {
    for (const shell of shellsOfKind(event.incognito)) {
        if (event.type === "summary") shell.send("sessions:summary", event.summary);
        else if (event.type === "removed") shell.send("sessions:removed", event.id);
        else if (event.type === "messages") shell.send("sessions:messages", event.id, event.from, event.messages);
        else shell.send("sessions:detail", event.id, { notes: event.notes, checklist: event.checklist });
    }
}

function sendToSessionShells(sessionId: string, channel: string, ...args: unknown[]) {
    const info = sessionStore.info(sessionId);
    if (!info) return;
    for (const shell of shellsOfKind(info.incognito)) shell.send(channel, sessionId, ...args);
}

/** The session exists and belongs to the kind of window `sender` is (regular or incognito). */
function sessionVisibleTo(sender: Electron.WebContents, sessionId: unknown): sessionId is string {
    const config = configFor(sender);
    const info = isValidSessionId(sessionId) ? sessionStore.info(sessionId) : null;
    return !!config && !!info && info.incognito === config.incognito;
}

function setSessionStatus(sessionId: string, status: SessionStatus) {
    if (sessionStore.has(sessionId)) sessionStore.update(sessionId, { status });
}

/**
 * Every event of conversation `sessionId`'s agent: recorded in its session (if it has one; the
 * benchmark's runs don't) and sent on to the main window, where evalMode also taps them.
 */
function agentEvent(sessionId: string, channel: string, payload?: unknown) {
    if (sessionStore.has(sessionId)) recordAgentEvent(sessionId, channel, payload);
    getMainWindow()?.webContents.send(channel, sessionId, payload);
}

function recordAgentEvent(sessionId: string, channel: string, payload: unknown) {
    const text = typeof payload === "string" ? payload.trim() : "";
    switch (channel) {
        case "agent:action":
            if (text) sessionStore.appendMessages(sessionId, { role: "agent", text: payload as string });
            break;
        case "agent:warn":
            if (text) sessionStore.appendMessages(sessionId, { role: "warning", text });
            break;
        case "agent:mode":
            // A run starts by announcing its mode; it isn't repeated if nothing happened since the same line.
            if (text) sessionStore.updateMessages(sessionId, (messages) => withViewMode(messages, text));
            break;
        case "agent:notes":
        case "agent:plan":
            sessionStore.detailChanged(sessionId);
            break;
        case "agent:resumable":
            sessionStore.update(sessionId, { resumable: payload === true });
            break;
        case "agent:done":
            if (text) sessionStore.appendMessages(sessionId, { role: "reply", text });
            returnToChat(sessionId);
            break;
    }
}

/**
 * Called when a conversation's agent run ends. In Auto (and in a Chat conversation that
 * handed a task to the agent) the conversation goes back to chat, which is marked in it.
 */
function returnToChat(sessionId: string) {
    const info = sessionStore.info(sessionId);
    if (!info || (!info.handedOff && info.mode !== "auto")) return;
    sessionStore.updateMessages(sessionId, withChatMarker);
    if (info.handedOff) sessionStore.update(sessionId, { handedOff: false, mode: "chat" });
}

/** Asks for a generated title once per conversation (the first words of its first message until then). */
function titleSession(sessionId: string) {
    const info = sessionStore.info(sessionId);
    if (!info || info.titled) return;
    const first = sessionStore.messages(sessionId).find((m) => m.role === "user")?.text;
    if (!first) return;
    sessionStore.update(sessionId, { titled: true });
    void generateSessionTitle(first).then((title) => {
        if (title && sessionStore.has(sessionId)) sessionStore.update(sessionId, { title });
    });
}

/** Starts the conversation's agent on `text`; `chatContext` is chat it hasn't seen. */
function startSessionAgent(sessionId: string, text: string, chatContext: ChatTurn[]) {
    titleSession(sessionId);
    sessionStore.update(sessionId, { status: "running", resumable: false });
    void runAgent({ sessionId, text, ...(chatContext.length > 0 ? { chatContext } : {}) });
}

/**
 * Hands `task` to the conversation's agent from chat. `fromChatTab` is the full-page Chat tab's
 * conversation when the task comes from there (the task is then shown here first); otherwise
 * this conversation's own chat turns since the agent last ran are passed along. A Chat
 * conversation becomes an agent one for the run and goes back to chat when it ends.
 */
function handOffToAgent(sessionId: string, task: string, fromChatTab?: ChatTurn[], ownTurns?: ChatTurn[]) {
    const info = sessionStore.info(sessionId);
    if (!info) return;
    const before = sessionStore.messages(sessionId);
    const chatContext = withoutRepeatedTask(fromChatTab ?? ownTurns ?? chatTurnsSinceAgent(before), task);
    sessionStore.appendMessages(sessionId, ...(fromChatTab ? [{ role: "user" as const, text: task }] : []), { role: "mode", text: "agent" });
    if (info.mode === "chat") sessionStore.update(sessionId, { mode: "agent", handedOff: true });
    startSessionAgent(sessionId, task, chatContext);
}

/** Creates the session on its first message; false if it belongs to the other kind of window. */
function ensureSession(sender: Electron.WebContents, sessionId: string, mode: SessionMode, firstText: string): boolean {
    const incognito = !!configFor(sender)?.incognito;
    const info = sessionStore.info(sessionId);
    if (info) {
        if (info.incognito !== incognito) return false;
        if (info.mode !== mode) sessionStore.update(sessionId, { mode });
        return true;
    }
    const title = firstText.replace(/\s+/g, " ").trim().slice(0, 40) || (mode === "agent" ? "Agent task" : "Conversation");
    sessionStore.create(sessionId, { mode, incognito, title });
    return true;
}

const MAX_MESSAGE_TEXT = 20_000;
const NO_AGENT_IN_INCOGNITO = "The agent can't work in a private window. Use a regular window to hand it a task.";

ipcMain.handle("sessions:list", (event) => {
    const config = configFor(event.sender);
    return config ? sessionStore.list(config.incognito) : [];
});

ipcMain.handle("sessions:get", (event, sessionId: unknown) => {
    return sessionVisibleTo(event.sender, sessionId) ? sessionStore.view(sessionId) : null;
});

ipcMain.handle("sessions:send", async (event, request: { sessionId?: unknown; text?: unknown; mode?: unknown; imageUrl?: unknown; activeTab?: unknown }) => {
    const sender = event.sender;
    const config = configFor(sender);
    const sessionId = request?.sessionId;
    const text = typeof request?.text === "string" ? request.text.trim().slice(0, MAX_MESSAGE_TEXT) : "";
    const mode = request?.mode;
    if (!config || !isValidSessionId(sessionId) || !text || !isSessionMode(mode)) return { error: true, text: "Invalid message." };
    if (!ensureSession(sender, sessionId, mode, text)) return { error: true, text: "Unknown conversation." };
    if (mode !== "chat") titleSession(sessionId);

    // In Auto, a message sent while this conversation's agent is running is a follow-up for it.
    const agentBusy = !!agentSlots.get(sessionId)?.currentRun;
    if (mode === "agent" || (mode === "auto" && agentBusy)) {
        const before = sessionStore.messages(sessionId);
        sessionStore.appendMessages(sessionId, { role: "user", text }, ...routeSwitchNotice("agent", before, mode));
        if (config.incognito) {
            sessionStore.appendMessages(sessionId, { role: "warning", text: NO_AGENT_IN_INCOGNITO });
            return { error: false };
        }
        // Main appends it to the conversation's transcript, so a follow-up like "I meant
        // wired earphones" is read against the earlier request rather than on its own.
        startSessionAgent(sessionId, text, chatTurnsSinceAgent(before));
        return { error: false };
    }

    if (sessionStore.info(sessionId)?.chatBusy) return { error: true, text: "A reply is still being written." };
    const imageUrl = typeof request.imageUrl === "string" && request.imageUrl.startsWith("data:image/") ? request.imageUrl : undefined;
    void runSessionChat(sender, sessionId, text, mode, imageUrl, parseChatActiveTab(request.activeTab));
    return { error: false };
});

// A task handed over from the full-page Chat tab (its chat model called run_browser_task).
ipcMain.handle("sessions:run-task", (event, request: { sessionId?: unknown; text?: unknown; mode?: unknown; chatContext?: unknown }) => {
    const config = configFor(event.sender);
    const sessionId = request?.sessionId;
    const text = typeof request?.text === "string" ? request.text.trim().slice(0, MAX_MESSAGE_TEXT) : "";
    const mode = isSessionMode(request?.mode) ? request.mode : "agent";
    // The agent drives the regular window only.
    if (!config || config.incognito || !isValidSessionId(sessionId) || !text) return { error: true, text: "Invalid task." };
    if (!ensureSession(event.sender, sessionId, mode, text)) return { error: true, text: "Unknown conversation." };
    const fromChatTab = request.chatContext === undefined ? undefined : sanitizeChatContext(request.chatContext);
    handOffToAgent(sessionId, text, fromChatTab);
    return { error: false };
});

ipcMain.on("sessions:set-mode", (event, sessionId: unknown, mode: unknown) => {
    if (sessionVisibleTo(event.sender, sessionId) && isSessionMode(mode)) sessionStore.update(sessionId, { mode });
});

ipcMain.on("sessions:rename", (event, sessionId: unknown, title: unknown) => {
    if (!sessionVisibleTo(event.sender, sessionId) || typeof title !== "string" || !title.trim()) return;
    sessionStore.update(sessionId, { title: title.trim(), titled: true });
});

ipcMain.on("sessions:delete", (event, sessionId: unknown) => {
    if (!sessionVisibleTo(event.sender, sessionId)) return;
    stopAgentRun(sessionId, { announce: false });
    agentSlots.delete(sessionId);
    sessionChats.get(sessionId)?.abort();
    sessionStore.remove(sessionId);
});

// ---- Sidebar chat -------------------------------------------------------------------
// Chat replies in a sidebar conversation are written here, into the session; the UI shows
// the reply as it streams (sessions:stream) and the finished message like any other.

/** Chat replies being written, by session: aborted when the session is deleted. */
const sessionChats = new Map<string, AbortController>();
/** Allow/Deny cards of sidebar chats (read_page), by session: card id -> answer. */
const sessionChatApprovals = new Map<string, Map<string, (decision: ApprovalDecision) => void>>();

ipcMain.on("sessions:chat-approval-response", (event, sessionId: unknown, id: unknown, decision: unknown) => {
    if (!sessionVisibleTo(event.sender, sessionId) || typeof id !== "string") return;
    sessionChatApprovals.get(sessionId)?.get(id)?.(decision === "allow" ? "allow" : "deny");
});

async function runSessionChat(sender: Electron.WebContents, sessionId: string, text: string, mode: SessionMode, imageUrl: string | undefined, activeTab: ChatActiveTab | null) {
    const incognito = !!configFor(sender)?.incognito;
    const before = sessionStore.messages(sessionId);
    sessionStore.appendMessages(sessionId, { role: "user", text }, ...(mode === "chat" ? routeSwitchNotice("chat", before, mode) : []));
    sessionStore.update(sessionId, { chatBusy: true });
    const controller = new AbortController();
    sessionChats.set(sessionId, controller);
    const approvals = new Map<string, (decision: ApprovalDecision) => void>();
    sessionChatApprovals.set(sessionId, approvals);

    // Set when the chat model hands the message to the agent (run_browser_task).
    let task: string | null = null;

    try {
        const ctx: ChatToolContext = {
            shell: sender,
            activeTab,
            incognito,
            mode: getApprovalMode(),
            requestApproval: (request) => new Promise<ApprovalDecision>((resolve) => {
                if (controller.signal.aborted) return resolve("deny");
                approvals.set(request.id, (decision) => {
                    if (!approvals.delete(request.id)) return;
                    sendToSessionShells(sessionId, "sessions:chat-approval-cleared", request.id);
                    resolve(decision);
                });
                sendToSessionShells(sessionId, "sessions:chat-approval", request);
            }),
            // The agent drives the regular window only.
            ...(incognito ? {} : {
                startBrowserTask: (requested: string) => {
                    task = requested;
                    return "The browser agent has started on this task in this conversation and will report back here.";
                },
            }),
        };
        const history = chatHistoryFor(sessionStore.messages(sessionId));
        const result = await streamChatReply({
            role: "conversant",
            body: chatPayload({ agentRole: "conversant", messages: history, imageUrl }, true),
            tools: chatToolsFor(activeTab, { browserTask: !incognito }),
            ctx,
            onDelta: (delta) => sendToSessionShells(sessionId, "sessions:stream", delta),
            stillWanted: () => sessionStore.has(sessionId),
            signal: controller.signal,
        });
        if (!sessionStore.has(sessionId)) return;
        if (result.error) {
            sessionStore.appendMessages(sessionId, { role: "warning", text: `Chat error: ${result.text || "unknown error"}` });
            return;
        }
        const reply = result.text.trim();
        if (task !== null) {
            // Whatever the model said before handing over stays a chat reply; then the agent takes over.
            if (reply) sessionStore.appendMessages(sessionId, { role: "reply", text: reply });
            startTaskFromChat(sessionId, task, text, mode);
            return;
        }
        if (reply) sessionStore.appendMessages(sessionId, ...(mode === "auto" ? routeSwitchNotice("chat", sessionStore.messages(sessionId), mode) : []), { role: "reply", text: reply });
    } catch (error) {
        if (controller.signal.aborted || !sessionStore.has(sessionId)) return;
        sessionStore.appendMessages(sessionId, { role: "warning", text: `Network error: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
        for (const answer of [...approvals.values()]) answer("deny");
        if (sessionChatApprovals.get(sessionId) === approvals) sessionChatApprovals.delete(sessionId);
        if (sessionChats.get(sessionId) === controller) sessionChats.delete(sessionId);
        sendToSessionShells(sessionId, "sessions:stream", null);
        sessionStore.update(sessionId, { chatBusy: false });
    }
}

/**
 * The chat model called run_browser_task on the user's message `userText`. Auto stays Auto
 * (the agent's run is marked in it); a Chat conversation is handed to the agent and goes
 * back to chat when the run ends. The agent gets the chat turns it hasn't seen (at least
 * the user's own message) once, plus the task as the model phrased it.
 */
function startTaskFromChat(sessionId: string, task: string, userText: string, mode: SessionMode) {
    const messages = sessionStore.messages(sessionId);
    const turns = chatTurnsSinceAgent(messages);
    if (turns.length === 0) turns.push({ role: "user", content: userText });
    if (mode === "auto") {
        sessionStore.appendMessages(sessionId, ...routeSwitchNotice("agent", messages, mode));
        startSessionAgent(sessionId, task, withoutRepeatedTask(turns, task));
    } else {
        handOffToAgent(sessionId, task, undefined, turns);
    }
}

// ---- Browsing history (PLAN.md 3.5) ----------------------------------------------------
// Regular windows only. The UI keeps a copy for the History page and the address bar's
// suggestions: it gets the list once (history:list) and then each change (history:changed).

function isRegularShell(sender: Electron.WebContents) {
    const config = configFor(sender);
    return !!config && !config.incognito;
}

function sendHistoryChange(change: unknown) {
    for (const shell of shellsOfKind(false)) shell.send("history:changed", change);
}

ipcMain.handle("history:list", (event) => {
    return isRegularShell(event.sender) ? { entries: historyStore.list(), cap: historyStore.cap } : { entries: [], cap: historyStore.cap };
});

ipcMain.on("history:add", (event, url: unknown) => {
    if (!isRegularShell(event.sender) || !isHttpUrl(url)) return;
    const entry = historyStore.add(url);
    if (entry) sendHistoryChange({ type: "add", entry });
});

ipcMain.on("history:set-title", (event, url: unknown, title: unknown) => {
    if (!isRegularShell(event.sender) || typeof url !== "string" || typeof title !== "string") return;
    if (historyStore.setTitle(url, title)) sendHistoryChange({ type: "title", url, title: historyStore.list()[0].title });
});

ipcMain.on("history:clear", (event) => {
    if (!isRegularShell(event.sender)) return;
    historyStore.clear();
    sendHistoryChange({ type: "clear" });
});
