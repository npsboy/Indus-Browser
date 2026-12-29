export {};

declare global {
  type BrowserCookie = {
    name: string;
    value: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    session?: boolean;
    expirationDate?: number;
    sameSite?: string;
  };

  type SearchEngine = "google" | "duckduckgo" | "brave" | "bing" | "startpage";

  type BrowserSettings = {
    shields: {
      blockTrackers: boolean;
      upgradeHttps: boolean;
      blockThirdPartyCookies: boolean;
      sendGpc: boolean;
      preventWebRtcLeak: boolean;
    };
    shieldsDownSites: string[];
    customBlockList: string[];
    searchEngine: SearchEngine;
    secureDns: { mode: "off" | "automatic" | "secure"; provider: "cloudflare" | "quad9" | "google" | "mullvad" | "custom"; customUrl: string };
    proxy: { mode: "system" | "direct" | "custom"; rules: string; bypass: string };
    approvalMode: ApprovalMode;
  };

  /** How often the agent asks before acting (src/agent/safety). Masking, incognito and sensitive-site approval always apply. */
  type ApprovalMode = "strict" | "balanced" | "autonomous";
  type ApprovalDecision = "allow" | "deny";

  /** Mirrors src/agent/approvalTypes.ts. */
  type ActionApprovalRequest = {
    id: string;
    kind: "action";
    summary: string;
    reasons: string[];
    tool: string;
    url?: string;
    alwaysOn: boolean;
  };
  type TakeoverRequest = {
    id: string;
    kind: "takeover";
    reason: string;
    url?: string;
    source: "model" | "stuck";
  };
  type AgentApprovalRequest = ActionApprovalRequest | TakeoverRequest;

  type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

  type ShieldsTabState = { site: string; shieldsUp: boolean; blocked: number };

  type UiRect = { x: number; y: number; width: number; height: number };

  /** Mirrors src/tabManager.ts (TabSnapshot / TabsState / TabEvent). Main owns the tabs (PLAN.md 3.1). */
  type TabError = { kind: "load"; code: number; description: string; url: string } | { kind: "crash" };
  type TabSnapshot = {
    id: string;
    url: string;
    title?: string;
    isActive: boolean;
    faviconUrl?: string | null;
    isLoading?: boolean;
    history: string[];
    historyIndex: number;
    webContentsId: number | null;
    zoom: number;
    audible: boolean;
    muted: boolean;
    error?: TabError;
  };
  type TabsState = { tabs: TabSnapshot[]; closedCount: number; agentTabs: Record<string, string> };
  type PageContextMenuParams = {
    x: number;
    y: number;
    viewX: number;
    viewY: number;
    linkURL: string;
    srcURL: string;
    mediaType: string;
    selectionText: string;
    isEditable: boolean;
    dictionarySuggestions: string[];
    editFlags: { canUndo: boolean; canRedo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canDelete: boolean; canSelectAll: boolean; canEditRichly: boolean };
  };
  type TabEvent =
    | { type: "visit"; tabId: string; url: string }
    | { type: "title"; tabId: string; url: string; title: string }
    | { type: "context-menu"; tabId: string; params: PageContextMenuParams }
    | { type: "hover-url"; tabId: string; url: string }
    | { type: "found"; tabId: string; activeMatch: number; matches: number }
    | { type: "zoom-bubble"; tabId: string }
    | { type: "devtools-closed"; tabId: string }
    | { type: "mouse"; tabId: string; x: number; y: number }
    | { type: "page-focus"; tabId: string };
  type TabsApi = {
    init: (legacyTabs: unknown) => TabsState;
    onState: (callback: (state: TabsState) => void) => (() => void);
    onEvent: (callback: (event: TabEvent) => void) => (() => void);
    create: (request: { id: string; url: string; background?: boolean; openerId?: string }) => void;
    activate: (tabId: string, focusPage?: boolean) => void;
    close: (tabId: string) => void;
    closeOthers: (keepId: string, onlyToRight: boolean) => void;
    reopenClosed: () => string | null;
    reorder: (order: string[]) => void;
    navigate: (tabId: string, url: string, focusPage?: boolean) => void;
    commitUrl: (tabId: string, url: string) => void;
    back: (tabId: string) => void;
    forward: (tabId: string) => void;
    reload: (tabId: string, ignoreCache?: boolean) => void;
    stop: (tabId: string) => void;
    setTitle: (tabId: string, title: string) => void;
    toggleMuted: (tabId: string) => void;
    zoom: (tabId: string, direction: 1 | -1 | 0) => void;
    find: (tabId: string, query: string, forward: boolean, findNext: boolean) => void;
    stopFind: (tabId: string) => void;
    pageCommand: (tabId: string, command: string, arg?: unknown) => void;
    focusPage: (tabId: string) => void;
    setPageArea: (rect: UiRect) => void;
    trackMouse: (on: boolean) => void;
    openDevTools: (tabId: string, inspectAt?: { x: number; y: number }) => void;
    closeDevTools: (tabId: string) => void;
    setDevToolsBounds: (tabId: string, rect: UiRect | null) => void;
  };

  interface Window {
    api?: {
      ping: () => Promise<unknown>;
      windowConfig: { incognito: boolean; partition: string; initialUrl?: string };
      openIncognitoWindow: (url?: string) => void;
      minimizeWindow: () => void;
      maximizeWindow: () => void;
      closeWindow: () => void;
      tabs: TabsApi;
      overlay: {
        set: (slot: string, rect: UiRect | null, focusable?: boolean) => void;
        focus: (slot: string) => void;
        focusUi: () => void;
      };
      onBrowserCommand: (callback: (name: string, arg?: number) => void) => (() => void);
      onWindowMaximized: (callback: (maximized: boolean) => void) => (() => void);
      onWindowBlur: (callback: () => void) => (() => void);
      isWindowMaximized: () => Promise<boolean>;
      writeClipboardText: (text: string) => void;
      getAllCookies: () => Promise<BrowserCookie[]>;
      countCookiesForUrl: (url: string) => Promise<number>;
      removeCookie: (cookie: { domain?: string; path?: string; secure?: boolean; name: string }) => Promise<void>;
      clearSiteData: (site: string) => Promise<void>;
      clearAllSiteData: () => Promise<void>;
      getLocationMask: () => Promise<{ enabled: boolean; proxy: string }>;
      setLocationMask: (patch: { enabled?: boolean; proxy?: string }) => Promise<{ enabled: boolean; proxy: string }>;
      onLocationMaskChanged: (callback: (mask: { enabled: boolean; proxy: string }) => void) => (() => void);
      getSettings: () => Promise<BrowserSettings>;
      updateSettings: (patch: DeepPartial<BrowserSettings>) => Promise<BrowserSettings>;
      onSettingsChanged: (callback: (settings: BrowserSettings) => void) => (() => void);
      getShieldsTabState: (webContentsId: number) => Promise<ShieldsTabState | null>;
      setShieldsForSite: (site: string, up: boolean) => Promise<BrowserSettings>;
      onDownloadStarted: (callback: (_event: any, info: { id: string; filename: string }) => void) => (() => void);
      onDownloadProgress: (callback: (_event: any, info: { id: string; percent: number | null }) => void) => (() => void);
      onDownloadDone: (callback: (_event: any, info: { id: string; success: boolean; path: string }) => void) => (() => void);
      showItemInFolder: (filePath: string) => void;
      onAgentReloadActiveTab: (callback: () => void) => (() => void);
      onAgentCloseActiveTab: (callback: () => void) => (() => void);
      runAgentInstruction: (request: { sessionId: string; text: string; chatContext?: { role: 'user' | 'assistant'; content: string }[] }) => Promise<void>;
      onAgentCursorFlash: (callback: (_event: any, sessionId: string, pos: { x: number; y: number }) => void) => (() => void);
      onAgentAction: (callback: (_event: any, sessionId: string, description: string) => void) => (() => void);
      stopAgent: (sessionId: string) => void;
      pauseAgent: (sessionId: string) => void;
      resumeAgent: (sessionId: string) => void;
      onAgentDone: (callback: (_event: any, sessionId: string, answer: string) => void) => (() => void);
      onAgentWarn: (callback: (_event: any, sessionId: string, message: string) => void) => (() => void);
      onAgentPlan: (callback: (_event: any, sessionId: string, items: { text: string; done: boolean }[]) => void) => (() => void);
      onAgentResumable: (callback: (_event: any, sessionId: string, resumable: boolean) => void) => (() => void);
      onAgentStepDelay: (callback: (_event: any, sessionId: string, delay: { ms: number; reason?: string; isDefault?: boolean } | null) => void) => (() => void);
      onAgentStepWait: (callback: (_event: any, sessionId: string, wait: { ms: number }) => void) => (() => void);
      onAgentMode: (callback: (_event: any, sessionId: string, mode: 'dom' | 'visual' | 'screenshot') => void) => (() => void);
      onAgentTip: (callback: (_event: any, sessionId: string, tip: { id: string; auto: boolean; description: string; text: string }) => void) => (() => void);
      onAgentNotes: (callback: (_event: any, sessionId: string, notes: string) => void) => (() => void);
      chatRequest: (payload: any) => Promise<any>;
      chatStreamRequest: (
        payload: any,
        onChunk: (delta: string) => void,
        onApproval?: (event: { requestId: string; request: ActionApprovalRequest }) => void,
        onApprovalCleared?: (event: { requestId: string; id: string }) => void,
      ) => Promise<any>;
      respondChatApproval: (requestId: string, id: string, decision: ApprovalDecision) => void;
      onAgentApprovalRequest: (callback: (sessionId: string, request: AgentApprovalRequest) => void) => (() => void);
      onAgentApprovalCleared: (callback: (sessionId: string, id: string) => void) => (() => void);
      respondAgentApproval: (sessionId: string, id: string, decision: ApprovalDecision) => void;
      agentTakeoverDone: (sessionId: string, id: string) => void;
      getApprovalModeOverride: () => Promise<ApprovalMode | null>;
      searchRouteRequest: (text: string) => Promise<any>;
      classifyChatInput: (text: string) => Promise<any>;
      generateSessionTitle: (text: string) => Promise<any>;
    };
  }
}
