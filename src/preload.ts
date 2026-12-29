import {ipcRenderer, contextBridge} from 'electron';

type WindowConfig = { incognito: boolean; partition: string; initialUrl?: string };

// Fixed for the window's lifetime, and needed before the first render (it picks
// the starting tabs and the <webview> partition), hence the synchronous fetch.
const windowConfig: WindowConfig = ipcRenderer.sendSync('window:get-config');

function openIncognitoWindow(url?: string) {
    ipcRenderer.send('window:new-incognito', url);
}

function ping(){
    return ipcRenderer.invoke('ping');
}

function minimizeWindow() {
    ipcRenderer.send('minimize-window');
}

function maximizeWindow() {
    ipcRenderer.send('maximize-window');
}

function closeWindow() {
    ipcRenderer.send('close-window');
}

function onBrowserCommand(callback: (name: string, arg?: number) => void) {
  const listener = (_event: unknown, name: string, arg?: number) => callback(name, arg);
  ipcRenderer.on("browser:command", listener);
  return () => ipcRenderer.removeListener("browser:command", listener);
}

function onWindowMaximized(callback: (maximized: boolean) => void) {
  const listener = (_event: unknown, maximized: boolean) => callback(maximized);
  ipcRenderer.on("window:maximized", listener);
  return () => ipcRenderer.removeListener("window:maximized", listener);
}

function onWindowBlur(callback: () => void) {
  ipcRenderer.on("window:blur", callback);
  return () => ipcRenderer.removeListener("window:blur", callback);
}

function isWindowMaximized(): Promise<boolean> {
  return ipcRenderer.invoke("window:is-maximized");
}

type NavCommit = { webContentsId: number; url: string; inPlace: boolean; replaced: boolean };

function onNavCommit(callback: (info: NavCommit) => void) {
  const listener = (_event: unknown, info: NavCommit) => callback(info);
  ipcRenderer.on("browser:nav-commit", listener);
  return () => ipcRenderer.removeListener("browser:nav-commit", listener);
}

function onAudioState(callback: (info: { webContentsId: number; audible: boolean }) => void) {
  const listener = (_event: unknown, info: { webContentsId: number; audible: boolean }) => callback(info);
  ipcRenderer.on("browser:audio-state", listener);
  return () => ipcRenderer.removeListener("browser:audio-state", listener);
}

function writeClipboardText(text: string) {
  ipcRenderer.send("clipboard:write-text", text);
}

function openDevTools(targetId: number, hostId: number, inspectAt?: { x: number; y: number }) {
  ipcRenderer.send("devtools:open", targetId, hostId, inspectAt);
}

function closeDevTools(targetId: number) {
  ipcRenderer.send("devtools:close", targetId);
}

function onDevToolsClosed(callback: (targetId: number) => void) {
  const listener = (_event: unknown, targetId: number) => callback(targetId);
  ipcRenderer.on("devtools:closed", listener);
  return () => ipcRenderer.removeListener("devtools:closed", listener);
}

function getAllCookies(): Promise<any[]> {
  return ipcRenderer.invoke("cookies:get-all");
}

function countCookiesForUrl(url: string): Promise<number> {
  return ipcRenderer.invoke("cookies:count-for-url", url);
}

function removeCookie(cookie: { domain?: string; path?: string; secure?: boolean; name: string }): Promise<void> {
  return ipcRenderer.invoke("cookies:remove", cookie);
}

function clearSiteData(site: string): Promise<void> {
  return ipcRenderer.invoke("cookies:clear-site", site);
}

function clearAllSiteData(): Promise<void> {
  return ipcRenderer.invoke("cookies:clear-all");
}

type GuestPoint = { x: number; y: number };

function onPinchZoom(callback: (direction: "in" | "out", point?: GuestPoint) => void) {
  const listener = (_event: unknown, direction: "in" | "out", point?: GuestPoint) => callback(direction, point);
  ipcRenderer.on("browser:pinch-zoom", listener);
  return () => ipcRenderer.removeListener("browser:pinch-zoom", listener);
}

function onPinchPan(callback: (info: { webContentsId: number; dx: number; dy: number }) => void) {
  const listener = (_event: unknown, info: { webContentsId: number; dx: number; dy: number }) => callback(info);
  ipcRenderer.on("browser:pinch-pan", listener);
  return () => ipcRenderer.removeListener("browser:pinch-pan", listener);
}

function setPinchZoomed(webContentsId: number, zoomed: boolean) {
  ipcRenderer.send("browser:set-pinch-zoomed", webContentsId, zoomed);
}

function onDownloadStarted(callback: (_event: any, info: { id: string; filename: string }) => void) {
  ipcRenderer.on("browser:download-started", callback);
  return () => ipcRenderer.removeListener("browser:download-started", callback);
}

function onDownloadProgress(callback: (_event: any, info: { id: string; percent: number | null }) => void) {
  ipcRenderer.on("browser:download-progress", callback);
  return () => ipcRenderer.removeListener("browser:download-progress", callback);
}

function onDownloadDone(callback: (_event: any, info: { id: string; success: boolean; path: string }) => void) {
  ipcRenderer.on("browser:download-done", callback);
  return () => ipcRenderer.removeListener("browser:download-done", callback);
}

function showItemInFolder(filePath: string) {
  ipcRenderer.send("show-item-in-folder", filePath);
}

function onAgentReloadActiveTab(callback: () => void) {
  ipcRenderer.on("agent:reload-active-tab", callback);
  return () => ipcRenderer.removeListener("agent:reload-active-tab", callback);
}

function onAgentCloseActiveTab(callback: () => void) {
  ipcRenderer.on("agent:close-active-tab", callback);
  return () => ipcRenderer.removeListener("agent:close-active-tab", callback);
}

// Each sidebar conversation (`sessionId`) has its own agent and transcript; several can run at
// once. Messages are sent through `sessions` below; agent events arrive tagged with the
// sessionId they belong to (main has already recorded them in the session).

function onAgentCursorFlash(callback: (_event: any, sessionId: string, pos: { x: number; y: number }) => void) {
  ipcRenderer.on("agent:cursor-flash", callback);
  return () => ipcRenderer.removeListener("agent:cursor-flash", callback);
}

function onAgentAction(callback: (_event: any, sessionId: string, description: string) => void) {
  ipcRenderer.on("agent:action", callback);
  return () => ipcRenderer.removeListener("agent:action", callback);
}

function stopAgent(sessionId: string) {
  ipcRenderer.send('agent:stop', sessionId);
}

function pauseAgent(sessionId: string) {
  ipcRenderer.send('agent:pause', sessionId);
}

// Unpauses a paused run, or continues a run that ended resumable (see onAgentResumable).
function resumeAgent(sessionId: string) {
  ipcRenderer.send('agent:resume', sessionId);
}

function onAgentDone(callback: (_event: any, sessionId: string, answer: string) => void) {
  ipcRenderer.on('agent:done', callback);
  return () => ipcRenderer.removeListener('agent:done', callback);
}

function onAgentWarn(callback: (_event: any, sessionId: string, message: string) => void) {
  ipcRenderer.on('agent:warn', callback);
  return () => ipcRenderer.removeListener('agent:warn', callback);
}

function onAgentNotes(callback: (_event: any, sessionId: string, notes: string) => void) {
  ipcRenderer.on('agent:notes', callback);
  return () => ipcRenderer.removeListener('agent:notes', callback);
}

function onAgentTip(callback: (_event: any, sessionId: string, tip: { id: string; auto: boolean; description: string; text: string }) => void) {
  ipcRenderer.on('agent:tip', callback);
  return () => ipcRenderer.removeListener('agent:tip', callback);
}

// The agent's checklist (plan tool), whole, each time it changes and when a run starts.
function onAgentPlan(callback: (_event: any, sessionId: string, items: { text: string; done: boolean }[]) => void) {
  ipcRenderer.on('agent:plan', callback);
  return () => ipcRenderer.removeListener('agent:plan', callback);
}

// true when a run ended with its transcript kept (error, step budget, stuck): resumeAgent continues it.
function onAgentResumable(callback: (_event: any, sessionId: string, resumable: boolean) => void) {
  ipcRenderer.on('agent:resumable', callback);
  return () => ipcRenderer.removeListener('agent:resumable', callback);
}

// The step delay the planner set for the run (null if none), and each wait as it starts.
function onAgentStepDelay(callback: (_event: any, sessionId: string, delay: { ms: number; reason?: string; isDefault?: boolean } | null) => void) {
  ipcRenderer.on('agent:step-delay', callback);
  return () => ipcRenderer.removeListener('agent:step-delay', callback);
}

// How the agent sees the page: "dom" (text snapshot), "visual" (screenshot every step), or "screenshot" (one-off).
function onAgentMode(callback: (_event: any, sessionId: string, mode: 'dom' | 'visual' | 'screenshot') => void) {
  ipcRenderer.on('agent:mode', callback);
  return () => ipcRenderer.removeListener('agent:mode', callback);
}

function onAgentStepWait(callback: (_event: any, sessionId: string, wait: { ms: number }) => void) {
  ipcRenderer.on('agent:step-wait', callback);
  return () => ipcRenderer.removeListener('agent:step-wait', callback);
}

function onOpenUrlInNewTab(callback: (_event: any, url: string, info?: { disposition?: string; openerId?: number }) => void) {
  ipcRenderer.on('browser:open-url-in-new-tab', callback);
  return () => ipcRenderer.removeListener('browser:open-url-in-new-tab', callback);
}

function chatRequest(payload: any): Promise<any> {
    return ipcRenderer.invoke('chat-request', payload);
}

// `chat:approval-request` / `chat:approval-cleared` for a chat request (read_page asking to share the page).
type ChatApprovalEvent = { requestId: string; request: any };

/**
 * Streams a chat reply. `onApproval` is called when a chat tool (read_page) needs the
 * user's OK; answer with respondChatApproval(requestId, request.id, decision).
 * `onApprovalCleared` says the card is no longer needed. `onTask` gets the task when the
 * model hands one to the browser agent (run_browser_task; offered when `payload.browserTask`).
 */
function chatStreamRequest(
    payload: any,
    onChunk: (delta: string) => void,
    onApproval?: (event: ChatApprovalEvent) => void,
    onApprovalCleared?: (event: { requestId: string; id: string }) => void,
    onTask?: (task: string) => void,
): Promise<any> {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const chunkChannel = `chat-stream-chunk-${requestId}`;
    const doneChannel = `chat-stream-done-${requestId}`;
    const taskChannel = `chat-stream-task-${requestId}`;

    return new Promise((resolve) => {
        const onChunkEvent = (_event: any, delta: string) => onChunk(delta);
        const onTaskEvent = (_event: any, task: string) => onTask?.(task);
        const onApprovalEvent = (_event: any, id: string, request: any) => {
            if (id !== requestId) return;
            // A caller with no card to show (ChatPage) can't approve anything.
            if (onApproval) onApproval({ requestId, request });
            else respondChatApproval(requestId, request?.id, "deny");
        };
        const onClearedEvent = (_event: any, id: string, cardId: string) => {
            if (id === requestId) onApprovalCleared?.({ requestId, id: cardId });
        };
        const onDoneEvent = (_event: any, result: any) => {
            ipcRenderer.removeListener(chunkChannel, onChunkEvent);
            ipcRenderer.removeListener(doneChannel, onDoneEvent);
            ipcRenderer.removeListener(taskChannel, onTaskEvent);
            ipcRenderer.removeListener("chat:approval-request", onApprovalEvent);
            ipcRenderer.removeListener("chat:approval-cleared", onClearedEvent);
            resolve(result);
        };

        ipcRenderer.on(chunkChannel, onChunkEvent);
        ipcRenderer.on(doneChannel, onDoneEvent);
        ipcRenderer.on(taskChannel, onTaskEvent);
        ipcRenderer.on("chat:approval-request", onApprovalEvent);
        ipcRenderer.on("chat:approval-cleared", onClearedEvent);
        ipcRenderer.send('chat-request-stream', { requestId, payload });
    });
}

function respondChatApproval(requestId: string, id: string, decision: 'allow' | 'deny') {
    ipcRenderer.send('chat:approval-response', requestId, id, decision);
}

// ---- Agent approval gate and takeover (contract: src/agent/approvalTypes.ts) ----
function onAgentApprovalRequest(callback: (sessionId: string, request: any) => void) {
    const listener = (_event: unknown, sessionId: string, request: any) => callback(sessionId, request);
    ipcRenderer.on('agent:approval-request', listener);
    return () => ipcRenderer.removeListener('agent:approval-request', listener);
}

function onAgentApprovalCleared(callback: (sessionId: string, id: string) => void) {
    const listener = (_event: unknown, sessionId: string, id: string) => callback(sessionId, id);
    ipcRenderer.on('agent:approval-cleared', listener);
    return () => ipcRenderer.removeListener('agent:approval-cleared', listener);
}

function respondAgentApproval(sessionId: string, id: string, decision: 'allow' | 'deny') {
    ipcRenderer.send('agent:approval-response', sessionId, id, decision);
}

function agentTakeoverDone(sessionId: string, id: string) {
    ipcRenderer.send('agent:takeover-done', sessionId, id);
}

function getApprovalModeOverride(): Promise<'strict' | 'balanced' | 'autonomous' | null> {
    return ipcRenderer.invoke('approval-mode:env-override');
}

function searchRouteRequest(text: string): Promise<any> {
    return ipcRenderer.invoke('search-route-request', text);
}

type LocationMask = { enabled: boolean; proxy: string };

function getLocationMask(): Promise<LocationMask> {
  return ipcRenderer.invoke("location-mask:get");
}

function setLocationMask(patch: Partial<LocationMask>): Promise<LocationMask> {
  return ipcRenderer.invoke("location-mask:set", patch);
}

function onLocationMaskChanged(callback: (mask: LocationMask) => void) {
  const listener = (_event: unknown, mask: LocationMask) => callback(mask);
  ipcRenderer.on("location-mask:changed", listener);
  return () => ipcRenderer.removeListener("location-mask:changed", listener);
}

function getSettings(): Promise<any> {
  return ipcRenderer.invoke("settings:get");
}

function updateSettings(patch: unknown): Promise<any> {
  return ipcRenderer.invoke("settings:update", patch);
}

function onSettingsChanged(callback: (settings: any) => void) {
  const listener = (_event: unknown, settings: any) => callback(settings);
  ipcRenderer.on("settings:changed", listener);
  return () => ipcRenderer.removeListener("settings:changed", listener);
}

function getShieldsTabState(webContentsId: number): Promise<any> {
  return ipcRenderer.invoke("shields:get-tab-state", webContentsId);
}

function setShieldsForSite(site: string, up: boolean): Promise<any> {
  return ipcRenderer.invoke("shields:set-site", site, up);
}

// ---- Sidebar sessions (main owns them: src/sessionStore.ts; events listed in main.ts) ----
type ChatTurn = { role: 'user' | 'assistant'; content: string };

function listen<A extends unknown[]>(channel: string, callback: (...args: A) => void) {
    const listener = (_event: unknown, ...args: unknown[]) => callback(...(args as A));
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.removeListener(channel, listener); };
}

const sessions = {
    list: (): Promise<any[]> => ipcRenderer.invoke('sessions:list'),
    get: (sessionId: string): Promise<any | null> => ipcRenderer.invoke('sessions:get', sessionId),
    /** A message typed in the sidebar; main decides (by mode) whether chat or the agent gets it. */
    send: (request: { sessionId: string; text: string; mode: 'agent' | 'chat' | 'auto'; imageUrl?: string; activeTab?: { url: string; title?: string; webContentsId?: number } }): Promise<any> =>
        ipcRenderer.invoke('sessions:send', request),
    /** Hands `text` to the conversation's agent; `chatContext` is the Chat tab's conversation when it comes from there. */
    runTask: (request: { sessionId: string; text: string; mode: 'agent' | 'chat' | 'auto'; chatContext?: ChatTurn[] }): Promise<any> =>
        ipcRenderer.invoke('sessions:run-task', request),
    setMode: (sessionId: string, mode: 'agent' | 'chat' | 'auto') => ipcRenderer.send('sessions:set-mode', sessionId, mode),
    rename: (sessionId: string, title: string) => ipcRenderer.send('sessions:rename', sessionId, title),
    remove: (sessionId: string) => ipcRenderer.send('sessions:delete', sessionId),
    respondChatApproval: (sessionId: string, id: string, decision: 'allow' | 'deny') => ipcRenderer.send('sessions:chat-approval-response', sessionId, id, decision),
    onSummary: (callback: (summary: any) => void) => listen('sessions:summary', callback),
    onRemoved: (callback: (sessionId: string) => void) => listen('sessions:removed', callback),
    onMessages: (callback: (sessionId: string, from: number, messages: any[]) => void) => listen('sessions:messages', callback),
    onDetail: (callback: (sessionId: string, detail: { notes: string; checklist: { text: string; done: boolean }[] }) => void) => listen('sessions:detail', callback),
    onStream: (callback: (sessionId: string, delta: string | null) => void) => listen('sessions:stream', callback),
    onChatApproval: (callback: (sessionId: string, request: any) => void) => listen('sessions:chat-approval', callback),
    onChatApprovalCleared: (callback: (sessionId: string, id: string) => void) => listen('sessions:chat-approval-cleared', callback),
};

// ---- Browsing history (main owns it; regular windows only) ----
const history = {
    list: (): Promise<{ entries: { url: string; title: string; visitedAt: number }[]; cap: number }> => ipcRenderer.invoke('history:list'),
    add: (url: string) => ipcRenderer.send('history:add', url),
    setTitle: (url: string, title: string) => ipcRenderer.send('history:set-title', url, title),
    clear: () => ipcRenderer.send('history:clear'),
    onChanged: (callback: (change: any) => void) => listen('history:changed', callback),
};

contextBridge.exposeInMainWorld('api', {
    ping: ping,
    windowConfig,
    openIncognitoWindow,
    minimizeWindow,
    maximizeWindow,
    closeWindow,
    onPinchZoom,
    onPinchPan,
    setPinchZoomed,
    onBrowserCommand,
    onWindowMaximized,
    onWindowBlur,
    isWindowMaximized,
    onAudioState,
    onNavCommit,
    writeClipboardText,
    openDevTools,
    closeDevTools,
    onDevToolsClosed,
    getAllCookies,
    countCookiesForUrl,
    removeCookie,
    clearSiteData,
    clearAllSiteData,
    getSettings,
    getLocationMask,
    setLocationMask,
    onLocationMaskChanged,
    updateSettings,
    onSettingsChanged,
    getShieldsTabState,
    setShieldsForSite,
    onDownloadStarted,
    onDownloadProgress,
    onDownloadDone,
    showItemInFolder,
    onAgentReloadActiveTab,
    onAgentCloseActiveTab,
    onAgentCursorFlash,
    onAgentAction,
    stopAgent,
    pauseAgent,
    resumeAgent,
    onAgentDone,
    onAgentWarn,
    onAgentPlan,
    onAgentResumable,
    onAgentStepDelay,
    onAgentStepWait,
    onAgentMode,
    onAgentNotes,
    onAgentTip,
    onOpenUrlInNewTab,
    chatRequest,
    chatStreamRequest,
    respondChatApproval,
    onAgentApprovalRequest,
    onAgentApprovalCleared,
    respondAgentApproval,
    agentTakeoverDone,
    getApprovalModeOverride,
    searchRouteRequest,
    sessions,
    history,
});
