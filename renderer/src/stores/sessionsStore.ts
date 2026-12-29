import { create } from "zustand";
import { isInternalUrl } from "../lib/internalUrls";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { activateTab } from "../lib/tabActions";
import { getAgentTabs, getGroups, getTabs, getWebContentsIdForTab, isClosing, useTabsStore } from "./tabsStore";

// ---- Sidebar sessions ---------------------------------------------------------
// Main owns the conversations (src/sessionStore.ts): their messages, the agent's notes and
// checklist, status and title. This UI shows the open one and sends intents (send, stop,
// resume, rename, delete); updates arrive as `sessions:*` events. Nothing is stored here.
//
// Each sidebar conversation has its own agent, working in its own tab; several can run at
// once. Their events arrive tagged with the conversation they belong to.

/**
 * Auto: the chat model answers each message, or hands it to the agent (its run_browser_task tool).
 * Chat offers the same tool; a chat that hands over a task goes back to chat when the run ends.
 */
export type AssistantMode = SessionMode;
export const ASSISTANT_MODE_LABELS: Record<AssistantMode, string> = { auto: 'Auto', agent: 'Agent', chat: 'Chat' };

/**
 * A 'mode' message marks where the conversation switched between chat and the agent; its text is the side it switched to.
 * A 'view' message marks how the agent sees the page from there on: 'dom', 'visual', or a one-off 'screenshot'.
 */
export type ChatMessage = SessionMessage;
export type AgentTip = { id: string; auto: boolean; description: string; text: string };
export type StepDelay = { ms: number; reason?: string; isDefault?: boolean; waitUntil?: number };

type SessionsStore = {
  /** Every conversation's summary (the session list), by id. */
  summaries: Record<string, SessionSummary>;
  /** The open conversation. A new conversation gets its id here; main creates it with the first message. */
  currentSessionId: string;
  /** The open conversation's messages, as main last sent them. */
  chatMessages: ChatMessage[];
  /** The open conversation's agent notepad and checklist (they live in its transcript in main). */
  agentNotes: string;
  checklist: SessionChecklistItem[];
  /** Task tips the agent has been sent in this conversation (automatic or asked for), newest last. */
  receivedTips: AgentTip[];
  expandedTips: Set<string>;
  expandedNotes: Set<number>;
  /** Message indexes of warning notices whose open state was flipped from its default (expanded). */
  toggledNotices: Set<number>;
  /** Agent step groups shown expanded, by the index of their first message. */
  notepadFlash: boolean;
  chatInput: string;
  /** Whether the sidebar is on screen: the open conversation belongs to the tab you're on, and it is open (see syncSidebar). */
  showAssistant: boolean;
  /** Conversations whose sidebar is open (it shows while you are on a tab that belongs to one of them). */
  sidebarSessions: Set<string>;
  /** The conversation the sidebar was opened or used on, per tab (tabs of an agent's group belong to it anyway). */
  tabSessions: Record<string, string>;
  showSessionHistory: boolean;
  /** The open conversation's mode (a new conversation keeps the last one picked). */
  assistantMode: AssistantMode;
  /** Chat replies being written, by conversation. */
  chatStreams: Record<string, string>;
  /** Conversations whose agent is running (or paused). */
  runningAgents: Record<string, { paused: boolean }>;
  /**
   * Cards an agent is waiting on, by conversation: Allow / Deny before a sensitive action, or
   * "Done, continue" after handing you control (PLAN.md 1.2). While one is open, the run waits.
   */
  pendingApprovals: Record<string, AgentApprovalRequest[]>;
  /** The chat's read_page tool asking to share the open page (PLAN.md 1.5). */
  chatApproval: { sessionId: string; request: ActionApprovalRequest } | null;
  /** The wait between steps the planner set for each running agent, and when its current wait ends. */
  stepDelays: Record<string, StepDelay>;
  stepDelayNow: number;
  /** Where the agent just clicked, over the tab you're looking at. */
  agentCursor: { x: number; y: number; sessionId: string } | null;
};

export const useSessionsStore = create<SessionsStore>(() => ({
  summaries: {},
  currentSessionId: crypto.randomUUID(),
  chatMessages: [],
  agentNotes: '',
  checklist: [],
  receivedTips: [],
  expandedTips: new Set(),
  expandedNotes: new Set(),
  toggledNotices: new Set(),
  notepadFlash: false,
  chatInput: '',
  showAssistant: false,
  sidebarSessions: new Set(),
  tabSessions: {},
  showSessionHistory: false,
  assistantMode: 'agent',
  chatStreams: {},
  runningAgents: {},
  pendingApprovals: {},
  chatApproval: null,
  stepDelays: {},
  stepDelayNow: Date.now(),
  agentCursor: null,
}));

const get = useSessionsStore.getState;
const set = useSessionsStore.setState;

/** Adds `key` to a set if it's missing, removes it if present (a new set). */
export function toggled<T>(prev: Set<T>, key: T): Set<T> {
  const next = new Set(prev);
  if (!next.delete(key)) next.add(key);
  return next;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  void _removed;
  return rest;
}

/** Whether the conversation's last answer came from the agent or from chat; null if nothing has answered yet. */
export function lastRoute(messages: ChatMessage[]): 'agent' | 'chat' | null {
  let sawReply = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, text } = messages[i];
    if (role === 'mode') return text === 'agent' ? 'agent' : 'chat';
    if (role === 'agent' || role === 'narration') return 'agent';
    if (role === 'reply') sawReply = true;
    // A reply with no agent steps between it and its user message was a chat reply.
    else if (role === 'user' && sawReply) return 'chat';
  }
  return sawReply ? 'chat' : null;
}

// ---- Conversations ------------------------------------------------------------

// The conversation whose view is being fetched: its message events are already in the answer.
let loadingSession: string | null = null;

/** Shows conversation `id`: its view comes from main. */
function loadSession(id: string) {
  loadingSession = id;
  window.api?.sessions.get(id).then(view => {
    if (get().currentSessionId !== id) return;
    loadingSession = null;
    if (!view) {
      startNewSidebarSession();
      return;
    }
    set({ chatMessages: view.messages, agentNotes: view.notes, checklist: view.checklist, assistantMode: view.mode });
  }).catch(() => {
    if (loadingSession === id) loadingSession = null;
  });
}

function resetConversationView() {
  set({
    chatMessages: [],
    agentNotes: '',
    checklist: [],
    receivedTips: [],
    expandedTips: new Set(),
    expandedNotes: new Set(),
    toggledNotices: new Set(),
    chatApproval: null,
  });
}

export function startNewSidebarSession() {
  resetConversationView();
  loadingSession = null;
  set({ chatInput: '', currentSessionId: crypto.randomUUID(), showSessionHistory: false });
}

/** The sidebar's "New session": a blank conversation, on the tab you're on. */
export function newSidebarSessionHere() {
  startNewSidebarSession();
  bindActiveTab(get().currentSessionId);
}

export function openSidebarSession(session: SessionSummary) {
  resetConversationView();
  set({ assistantMode: session.mode, currentSessionId: session.id, showSessionHistory: false });
  loadSession(session.id);
  bindActiveTab(session.id);
}

/** Deletes every conversation of this window kind (regular or incognito). */
export function deleteAllSidebarSessions() {
  window.api?.deleteAllSessions();
  localStorage.removeItem('indus-browser.session-projects.v1');
  const wasShowing = get().showAssistant;
  useSessionsStore.setState({ runningAgents: {}, tabSessions: {}, sidebarSessions: new Set() });
  startNewSidebarSession();
  if (wasShowing) bindActiveTab(get().currentSessionId);
  else syncSidebar();
}

export function deleteSidebarSession(sessionId: string) {
  window.api?.sessions.remove(sessionId);
  setAgentRunState(sessionId, null);
  forgetSidebarSession(sessionId);
}

/** A conversation is gone: nothing belongs to it; if it was on screen, a blank one takes its place on this tab. */
function forgetSidebarSession(sessionId: string) {
  const wasShowing = get().showAssistant && sessionId === get().currentSessionId;
  set(s => ({
    sidebarSessions: new Set([...s.sidebarSessions].filter(id => id !== sessionId)),
    tabSessions: Object.fromEntries(Object.entries(s.tabSessions).filter(([, id]) => id !== sessionId)),
  }));
  if (sessionId === get().currentSessionId) startNewSidebarSession();
  if (wasShowing) bindActiveTab(get().currentSessionId);
  else syncSidebar();
}

// ---- The sidebar follows your tab ----------------------------------------------------
// Each tab belongs to at most one conversation: the one the sidebar was opened or used on it,
// else the one whose agent works in it (the tabs of an agent's group all belong to it). The
// sidebar shows that conversation while you are on one of its tabs, if it was opened for it,
// and is gone on any other tab. Opening it on a tab with no conversation starts a blank one.

/** The conversation a tab belongs to, if any. */
export function sessionForTab(tab: { id: string; groupId?: string }): string | null {
  const bound = get().tabSessions[tab.id];
  if (bound) return bound;
  const group = tab.groupId ? getGroups().find(g => g.id === tab.groupId) : undefined;
  if (group?.sessionId) return group.sessionId;
  for (const [sessionId, tabId] of Object.entries(getAgentTabs())) if (tabId === tab.id) return sessionId;
  return null;
}

const activeTab = () => getTabs().find(t => t.isActive && !isClosing(t.id));

/** Shows conversation `id` (blank when main doesn't know it yet) without touching what belongs to which tab. */
function showSessionView(id: string) {
  resetConversationView();
  const known = get().summaries[id];
  loadingSession = null;
  set({ currentSessionId: id, showSessionHistory: false, ...(known ? { assistantMode: known.mode } : {}) });
  if (known) loadSession(id);
}

/** Makes the sidebar match the tab you're on: its conversation, and whether it is shown. */
function syncSidebar() {
  if (IS_INCOGNITO) return;
  const tab = activeTab();
  const sessionId = tab ? sessionForTab(tab) : null;
  if (sessionId && sessionId !== get().currentSessionId) showSessionView(sessionId);
  const visible = !!sessionId && get().sidebarSessions.has(sessionId);
  if (visible !== get().showAssistant) set({ showAssistant: visible });
}

/** Opens conversation `sessionId`'s sidebar (it shows once you're on one of its tabs). */
function openSidebarFor(sessionId: string) {
  if (!get().sidebarSessions.has(sessionId)) set(s => ({ sidebarSessions: new Set(s.sidebarSessions).add(sessionId) }));
  syncSidebar();
}

/** The tab you're on belongs to `sessionId` from now on, and its sidebar is open. */
function bindActiveTab(sessionId: string) {
  const tab = activeTab();
  if (tab && sessionForTab(tab) !== sessionId) set(s => ({ tabSessions: { ...s.tabSessions, [tab.id]: sessionId } }));
  openSidebarFor(sessionId);
}

/** The toolbar's Agent button. */
export function toggleSidebar() {
  const tab = activeTab();
  if (!tab || IS_INCOGNITO) return;
  const sessionId = sessionForTab(tab);
  if (!sessionId) {
    // Nothing belongs to this tab yet: a blank conversation does.
    startNewSidebarSession();
    bindActiveTab(get().currentSessionId);
    return;
  }
  set(s => {
    const next = new Set(s.sidebarSessions);
    if (!next.delete(sessionId)) next.add(sessionId);
    return { sidebarSessions: next };
  });
  syncSidebar();
}

// ---- Agents -------------------------------------------------------------------

export function setAgentRunState(sessionId: string, state: { paused: boolean } | null) {
  const wasRunning = !!get().runningAgents[sessionId];
  const next = { ...get().runningAgents };
  if (state) next[sessionId] = state;
  else delete next[sessionId];
  set({ runningAgents: next });
  // A task starts (from the sidebar, the Chat page or a chat handing it over): its transcript opens
  // in the sidebar, on the tab you started it from (the Chat page's tab included).
  if (state && !wasRunning) bindActiveTab(sessionId);
  if (!state) set(s => (s.stepDelays[sessionId] ? { stepDelays: without(s.stepDelays, sessionId) } : s));
}

function removeApproval(sessionId: string, id?: string) {
  set(s => {
    const prev = s.pendingApprovals;
    if (!prev[sessionId]) return s;
    const rest = id ? prev[sessionId].filter(r => r.id !== id) : [];
    const next = { ...prev };
    if (rest.length) next[sessionId] = rest;
    else delete next[sessionId];
    return { pendingApprovals: next };
  });
}

export function answerApproval(sessionId: string, id: string, decision: ApprovalDecision) {
  window.api?.respondAgentApproval(sessionId, id, decision);
  removeApproval(sessionId, id);
}

export function finishTakeover(sessionId: string, id: string) {
  window.api?.agentTakeoverDone(sessionId, id);
  removeApproval(sessionId, id);
}

export function answerChatApproval(decision: ApprovalDecision) {
  const { chatApproval } = get();
  if (!chatApproval) return;
  window.api?.sessions.respondChatApproval(chatApproval.sessionId, chatApproval.request.id, decision);
  set({ chatApproval: null });
}

/** Brings up the tab a conversation's agent works in (for a takeover). */
export function showAgentTab(sessionId: string) {
  const tabId = getAgentTabs()[sessionId];
  if (tabId && getTabs().some(t => t.id === tabId) && !isClosing(tabId)) activateTab(tabId);
}

/**
 * The tab you're looking at, sent with each chat message. The chat model reads it only
 * through its read_page tool, which asks first when the Approval mode or the page needs it.
 */
export function activeTabForChat(): { url: string; title?: string; webContentsId?: number } | undefined {
  const tab = getTabs().find(t => t.isActive && !isClosing(t.id));
  if (!tab) return undefined;
  const webContentsId = isInternalUrl(tab.url) ? null : getWebContentsIdForTab(tab.id);
  return { url: tab.url, title: tab.title, ...(webContentsId != null ? { webContentsId } : {}) };
}

/**
 * Hands a task to the agent. `chatTabHistory` is the conversation from the full-page
 * Chat tab when the task comes from there; otherwise main passes this conversation's chat along.
 */
export function startAgentRun(taskText: string, chatTabHistory?: ChatTurn[]) {
  // The agent drives the regular window; main ignores requests from incognito ones.
  if (IS_INCOGNITO) return;
  const { currentSessionId: sessionId, assistantMode } = get();
  set({ showSessionHistory: false });
  bindActiveTab(sessionId);
  // Auto mode already runs tasks itself, so it stays in Auto; a chat continues as an agent
  // conversation until the run ends (main switches it, and back).
  if (assistantMode === 'chat') set({ assistantMode: 'agent' });
  setAgentRunState(sessionId, { paused: false });
  void window.api?.sessions.runTask({ sessionId, text: taskText, mode: assistantMode, ...(chatTabHistory ? { chatContext: chatTabHistory } : {}) });
}

/** Continues the open conversation's last run where it stopped (same transcript; PLAN.md 2.7). */
export function resumeLastRun() {
  const sessionId = get().currentSessionId;
  // Main claims the agent's tab when it resumes (TabManager.claimAgentTab).
  setAgentRunState(sessionId, { paused: false });
  window.api?.resumeAgent(sessionId);
}

// Stop / pause / resume act on the open conversation's agent only.
export function stopAgent() {
  const sessionId = get().currentSessionId;
  window.api?.stopAgent(sessionId);
  setAgentRunState(sessionId, null);
  set({ agentCursor: null });
}

export function pauseAgent() {
  const sessionId = get().currentSessionId;
  window.api?.pauseAgent(sessionId);
  setAgentRunState(sessionId, { paused: true });
}

export function resumeAgent() {
  const sessionId = get().currentSessionId;
  window.api?.resumeAgent(sessionId);
  setAgentRunState(sessionId, { paused: false });
}

// ---- Main's events ------------------------------------------------------------

const offs: Array<(() => void) | undefined> = [];

// The session list, then its changes.
{
  let cancelled = false;
  const applyRunState = (summary: SessionSummary) => {
    const state = summary.status === 'running' ? { paused: false } : summary.status === 'paused' ? { paused: true } : null;
    const current = get().runningAgents[summary.id];
    if (!!state !== !!current || (state && current && state.paused !== current.paused)) setAgentRunState(summary.id, state);
  };
  // The last mode main reported per conversation. The picker follows only changes main makes
  // (a chat handing a task to the agent and getting it back); a conversation takes the picked
  // mode with its next message.
  const knownModes = new Map<string, SessionMode>();
  window.api?.sessions.list().then(list => {
    if (cancelled) return;
    set(s => {
      const next = { ...s.summaries };
      for (const summary of list) if (!next[summary.id]) next[summary.id] = summary;
      return { summaries: next };
    });
    list.forEach(summary => {
      applyRunState(summary);
      if (!knownModes.has(summary.id)) knownModes.set(summary.id, summary.mode);
    });
  }).catch(() => {});
  offs.push(() => { cancelled = true; });
  offs.push(window.api?.sessions.onSummary(summary => {
    set(s => ({ summaries: { ...s.summaries, [summary.id]: summary } }));
    applyRunState(summary);
    const previous = knownModes.get(summary.id);
    knownModes.set(summary.id, summary.mode);
    if (previous && previous !== summary.mode && summary.id === get().currentSessionId) set({ assistantMode: summary.mode });
  }));
  offs.push(window.api?.sessions.onRemoved(id => {
    set(s => (s.summaries[id] ? { summaries: without(s.summaries, id) } : s));
    setAgentRunState(id, null);
    forgetSidebarSession(id);
  }));
  offs.push(window.api?.sessions.onMessages((id, from, messages) => {
    if (id !== get().currentSessionId || loadingSession === id) return;
    const prev = get().chatMessages;
    if (from <= prev.length) set({ chatMessages: [...prev.slice(0, from), ...messages] });
    // Missed an update: fetch the whole view again.
    else queueMicrotask(() => loadSession(id));
  }));
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  offs.push(() => clearTimeout(flashTimer));
  offs.push(window.api?.sessions.onDetail((id, detail) => {
    if (id !== get().currentSessionId) return;
    if (detail.notes && detail.notes !== get().agentNotes) {
      set({ notepadFlash: true });
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => set({ notepadFlash: false }), 1200);
    }
    set({ checklist: detail.checklist, agentNotes: detail.notes });
  }));
  offs.push(window.api?.sessions.onStream((id, delta) => {
    set(s => {
      if (delta === null) return id in s.chatStreams ? { chatStreams: without(s.chatStreams, id) } : s;
      return { chatStreams: { ...s.chatStreams, [id]: (s.chatStreams[id] ?? '') + delta } };
    });
  }));
  offs.push(window.api?.sessions.onChatApproval((sessionId, request) => set({ chatApproval: { sessionId, request } })));
  offs.push(window.api?.sessions.onChatApprovalCleared((sessionId, id) => {
    set(s => (s.chatApproval && s.chatApproval.sessionId === sessionId && s.chatApproval.request.id === id ? { chatApproval: null } : s));
  }));
}

offs.push(window.api?.onAgentApprovalRequest((sessionId, request) => {
  set(s => ({ pendingApprovals: { ...s.pendingApprovals, [sessionId]: [...(s.pendingApprovals[sessionId] ?? []).filter(r => r.id !== request.id), request] } }));
  // Make sure it's seen: its sidebar opens (on the agent's tab; the Agent button has a badge meanwhile).
  if (sessionId === get().currentSessionId) set({ showSessionHistory: false });
  openSidebarFor(sessionId);
}));
offs.push(window.api?.onAgentApprovalCleared((sessionId, id) => removeApproval(sessionId, id)));

offs.push(window.api?.onAgentCursorFlash((_event: unknown, sessionId: string, pos: { x: number; y: number }) => {
  // Only meaningful over the tab you're looking at.
  const tabId = getAgentTabs()[sessionId];
  if (getTabs().find(t => t.id === tabId)?.isActive) set({ agentCursor: { x: pos.x, y: pos.y, sessionId } });
}));

// Main records the run's messages and status in the session; this only ends the live parts.
offs.push(window.api?.onAgentDone((_event: unknown, sessionId: string) => {
  setAgentRunState(sessionId, null);
  removeApproval(sessionId);
  if (get().agentCursor?.sessionId === sessionId) set({ agentCursor: null });
}));

offs.push(window.api?.onAgentTip((_event: unknown, sessionId: string, tip: AgentTip) => {
  if (sessionId !== get().currentSessionId) return;
  set(s => ({ receivedTips: [...s.receivedTips.filter(t => t.id !== tip.id), tip] }));
}));

offs.push(window.api?.onAgentStepDelay((_event: unknown, sessionId: string, delay: { ms: number; reason?: string; isDefault?: boolean } | null) => {
  set(s => {
    const rest = without(s.stepDelays, sessionId);
    return { stepDelays: delay ? { ...rest, [sessionId]: delay } : rest };
  });
}));
offs.push(window.api?.onAgentStepWait((_event: unknown, sessionId: string, wait: { ms: number }) => {
  const waitUntil = Date.now() + wait.ms;
  set({ stepDelayNow: Date.now() });
  set(s => (s.stepDelays[sessionId] ? { stepDelays: { ...s.stepDelays, [sessionId]: { ...s.stepDelays[sessionId], waitUntil } } } : s));
}));

// The sidebar follows the tab you're on (and the agents' tabs and groups as main reports them).
offs.push(useTabsStore.subscribe((state, prev) => {
  if (state.tabsState === prev.tabsState) return;
  const live = new Set(state.tabsState.tabs.map(t => t.id));
  const stale = Object.keys(get().tabSessions).filter(id => !live.has(id));
  if (stale.length) set(s => ({ tabSessions: Object.fromEntries(Object.entries(s.tabSessions).filter(([id]) => live.has(id))) }));
  syncSidebar();
}));

import.meta.hot?.dispose(() => offs.forEach(off => off?.()));
