import { useState, useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import "./App.css";
import logo from "./assets/logos/Logo-Orange.png";
import cursorIcon from "./assets/Icons/cursor-white.png";
import stopIcon from "./assets/Icons/Stop-white.png";
import pauseIcon from "./assets/Icons/Pause-White.png";
import playIcon from "./assets/Icons/Play-White.png";
import { useLoadingText } from "./hooks/useLoadingText";
import { useImageAttachment } from "./hooks/useImageAttachment";
import { getAgentTabs, getTabs, getWebContentsIdForTab, isClosing, useTabsStore } from "./stores/tabsStore";
import { useSettingsStore } from "./stores/settingsStore";
import { useChromeStore } from "./stores/chromeStore";
import { OverlayPortal } from "./lib/overlay";
import { isInternalUrl } from "./lib/internalUrls";
import { IS_INCOGNITO } from "./lib/windowConfig";
import { activateTab } from "./lib/tabActions";
import "./lib/mainEvents";
import { ApprovalCard, TakeoverCard } from "./components/ApprovalCard";
import { APPROVAL_MODE_ALWAYS_ON, APPROVAL_MODE_INFO, APPROVAL_MODE_ORDER } from "./lib/approvalMode";
import TabStrip from "./components/TabStrip";
import Toolbar from "./components/Toolbar";
import PageArea from "./components/PageArea";
import DevToolsPanels from "./components/DevToolsPanels";
import { ContextMenuHost, InteractionShield, MouseCoords } from "./components/ChromeOverlays";

// Auto: the chat model answers each message, or hands it to the agent (its run_browser_task tool).
// Chat offers the same tool; a chat that hands over a task goes back to chat when the run ends.
type AssistantMode = 'agent' | 'chat' | 'auto';
const ASSISTANT_MODE_LABELS: Record<AssistantMode, string> = { auto: 'Auto', agent: 'Agent', chat: 'Chat' };

function App() {
  const tabsState = useTabsStore((s) => s.tabsState);

  // A 'mode' message marks where the conversation switched between chat and the agent; its text is the side it switched to.
  // A 'view' message marks how the agent sees the page from there on: 'dom', 'visual', or a one-off 'screenshot'.
  type ChatMessage = SessionMessage;
  // ---- Sidebar sessions ---------------------------------------------------------
  // Main owns the conversations (src/sessionStore.ts): their messages, the agent's notes and
  // checklist, status and title. This UI shows the open one and sends intents (send, stop,
  // resume, rename, delete); updates arrive as `sessions:*` events. Nothing is stored here.
  // The open conversation's messages, as main last sent them.
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  // The open conversation's agent notepad and checklist (they live in its transcript in main).
  const [agentNotes, setAgentNotes] = useState('');
  const [currentChecklist, setCurrentChecklist] = useState<SessionChecklistItem[]>([]);
  const [isChecklistOpen, setIsChecklistOpen] = useState(true);
  const [isNotepadOpen, setIsNotepadOpen] = useState(false);
  const [expandedNotes, setExpandedNotes] = useState<Set<number>>(new Set());
  // Task tips the agent has been sent in this conversation (automatic or asked for), newest last.
  const [receivedTips, setReceivedTips] = useState<{ id: string; auto: boolean; description: string; text: string }[]>([]);
  const [isTipsOpen, setIsTipsOpen] = useState(false);
  const [expandedTips, setExpandedTips] = useState<Set<string>>(new Set());
  // Message indexes of warning notices whose open state was flipped from its default (expanded).
  const [toggledNotices, setToggledNotices] = useState<Set<number>>(new Set());
  const toggleNotice = (index: number) => setToggledNotices(prev => {
    const next = new Set(prev);
    if (!next.delete(index)) next.add(index);
    return next;
  });
  const [notepadFlash, setNotepadFlash] = useState(false);
  const [chatInput, setChatInput] = useState("");
  const chatEndRef = useRef<HTMLDivElement>(null);
  const [agentCursor, setAgentCursor] = useState<{ x: number; y: number } | null>(null);
  const [showAssistant, setShowAssistant] = useState(false);
  // The open conversation's mode (a new conversation keeps the last one picked).
  const [assistantMode, setAssistantMode] = useState<AssistantMode>('agent');
  // Chat replies being written, by conversation.
  const [chatStreams, setChatStreams] = useState<Record<string, string>>({});

  // Every conversation's summary (the session list), by id.
  const [sessionSummaries, setSessionSummaries] = useState<Record<string, SessionSummary>>({});
  const sidebarSessions = Object.values(sessionSummaries).sort((a, b) => b.updatedAt - a.updatedAt);
  // A new conversation gets its id here; main creates it with the first message.
  const [currentSessionId, setCurrentSessionIdState] = useState<string>(() => crypto.randomUUID());
  // Agent events arrive in listeners registered once, so they read the open conversation from here.
  const currentSessionIdRef = useRef(currentSessionId);
  function setCurrentSessionId(id: string) {
    currentSessionIdRef.current = id;
    setCurrentSessionIdState(id);
  }
  // The conversation whose view is being fetched: its message events are already in the answer.
  const loadingSessionRef = useRef<string | null>(null);
  const [showSessionHistory, setShowSessionHistory] = useState(false);
  const currentSummary = sessionSummaries[currentSessionId];
  const isChatLoading = !!currentSummary?.chatBusy;
  const chatStreamingReply = chatStreams[currentSessionId] ?? null;

  /** Shows conversation `id`: its view comes from main. */
  function loadSession(id: string) {
    loadingSessionRef.current = id;
    window.api?.sessions.get(id).then(view => {
      if (currentSessionIdRef.current !== id) return;
      loadingSessionRef.current = null;
      if (!view) {
        startNewSidebarSession();
        return;
      }
      setChatMessages(view.messages);
      setAgentNotes(view.notes);
      setCurrentChecklist(view.checklist);
      setAssistantMode(view.mode);
    }).catch(() => {
      if (loadingSessionRef.current === id) loadingSessionRef.current = null;
    });
  }

  function resetConversationView() {
    setChatMessages([]);
    setAgentNotes('');
    setCurrentChecklist([]);
    setReceivedTips([]);
    setExpandedTips(new Set());
    setExpandedNotes(new Set());
    setToggledNotices(new Set());
    setExpandedAgentGroups(new Set());
    setChatApproval(null);
  }

  function startNewSidebarSession() {
    resetConversationView();
    setChatInput("");
    loadingSessionRef.current = null;
    setCurrentSessionId(crypto.randomUUID());
    setShowSessionHistory(false);
  }

  function openSidebarSession(session: SessionSummary) {
    resetConversationView();
    setAssistantMode(session.mode);
    setCurrentSessionId(session.id);
    setShowSessionHistory(false);
    loadSession(session.id);
  }

  function deleteSidebarSession(sessionId: string) {
    window.api?.sessions.remove(sessionId);
    setAgentRunState(sessionId, null);
    if (sessionId === currentSessionIdRef.current) startNewSidebarSession();
  }

  // The session list, then its changes.
  useEffect(() => {
    let cancelled = false;
    const applyRunState = (summary: SessionSummary) => {
      const state = summary.status === 'running' ? { paused: false } : summary.status === 'paused' ? { paused: true } : null;
      const current = runningAgentsRef.current[summary.id];
      if (!!state !== !!current || (state && current && state.paused !== current.paused)) setAgentRunState(summary.id, state);
    };
    window.api?.sessions.list().then(list => {
      if (cancelled) return;
      setSessionSummaries(prev => {
        const next = { ...prev };
        for (const summary of list) if (!next[summary.id]) next[summary.id] = summary;
        return next;
      });
      list.forEach(summary => {
        applyRunState(summary);
        if (!knownModes.has(summary.id)) knownModes.set(summary.id, summary.mode);
      });
    }).catch(() => {});
    // The last mode main reported per conversation. The picker follows only changes main makes
    // (a chat handing a task to the agent and getting it back); a conversation takes the picked
    // mode with its next message.
    const knownModes = new Map<string, SessionMode>();
    const offSummary = window.api?.sessions.onSummary(summary => {
      setSessionSummaries(prev => ({ ...prev, [summary.id]: summary }));
      applyRunState(summary);
      const previous = knownModes.get(summary.id);
      knownModes.set(summary.id, summary.mode);
      if (previous && previous !== summary.mode && summary.id === currentSessionIdRef.current) setAssistantMode(summary.mode);
    });
    const offRemoved = window.api?.sessions.onRemoved(id => {
      setSessionSummaries(prev => {
        if (!prev[id]) return prev;
        const { [id]: _removed, ...rest } = prev;
        return rest;
      });
      setAgentRunState(id, null);
      if (id === currentSessionIdRef.current) startNewSidebarSession();
    });
    const offMessages = window.api?.sessions.onMessages((id, from, messages) => {
      if (id !== currentSessionIdRef.current || loadingSessionRef.current === id) return;
      setChatMessages(prev => {
        if (from <= prev.length) return [...prev.slice(0, from), ...messages];
        // Missed an update: fetch the whole view again.
        queueMicrotask(() => loadSession(id));
        return prev;
      });
    });
    let flashTimer: ReturnType<typeof setTimeout> | undefined;
    const offDetail = window.api?.sessions.onDetail((id, detail) => {
      if (id !== currentSessionIdRef.current) return;
      setCurrentChecklist(detail.checklist);
      setAgentNotes(prev => {
        if (detail.notes && detail.notes !== prev) {
          setNotepadFlash(true);
          clearTimeout(flashTimer);
          flashTimer = setTimeout(() => setNotepadFlash(false), 1200);
        }
        return detail.notes;
      });
    });
    const offStream = window.api?.sessions.onStream((id, delta) => {
      setChatStreams(prev => {
        if (delta === null) {
          if (!(id in prev)) return prev;
          const { [id]: _done, ...rest } = prev;
          return rest;
        }
        return { ...prev, [id]: (prev[id] ?? '') + delta };
      });
    });
    const offChatApproval = window.api?.sessions.onChatApproval((sessionId, request) => setChatApproval({ sessionId, request }));
    const offChatApprovalCleared = window.api?.sessions.onChatApprovalCleared((sessionId, id) => {
      setChatApproval(prev => (prev && prev.sessionId === sessionId && prev.request.id === id ? null : prev));
    });
    return () => {
      cancelled = true;
      clearTimeout(flashTimer);
      offSummary?.();
      offRemoved?.();
      offMessages?.();
      offDetail?.();
      offStream?.();
      offChatApproval?.();
      offChatApprovalCleared?.();
    };
  }, []);

  function formatSessionDate(timestamp: number): string {
    const date = new Date(timestamp);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  }
  const chatLoadingText = useLoadingText(isChatLoading);
  const imageAttachment = useImageAttachment();
  const [showAssistantMenu, setShowAssistantMenu] = useState(false);
  // ---- Agents ---------------------------------------------------------------
  // Each sidebar conversation has its own agent, working in its own tab; several can
  // run at once. Their events arrive tagged with the conversation they belong to.
  const [runningAgents, setRunningAgents] = useState<Record<string, { paused: boolean }>>({});
  const runningAgentsRef = useRef(runningAgents);
  const isAgentRunning = !!runningAgents[currentSessionId];
  const isAgentPaused = !!runningAgents[currentSessionId]?.paused;
  // The notepad and tips belong to the agent, so they show only while the conversation is on the agent's side.
  const showAgentPanels = !showSessionHistory
    && (assistantMode === 'agent' || (assistantMode === 'auto' && lastRoute(chatMessages) === 'agent'));

  function setAgentRunState(sessionId: string, state: { paused: boolean } | null) {
    const next = { ...runningAgentsRef.current };
    if (state) next[sessionId] = state;
    else delete next[sessionId];
    runningAgentsRef.current = next;
    setRunningAgents(next);
    if (!state) {
      setStepDelays(prev => {
        if (!prev[sessionId]) return prev;
        const { [sessionId]: _removed, ...rest } = prev;
        return rest;
      });
    }
  }

  // Cards an agent is waiting on, by conversation: Allow / Deny before a sensitive action, or
  // "Done, continue" after handing you control (PLAN.md 1.2). While one is open, the run waits.
  const [pendingApprovals, setPendingApprovals] = useState<Record<string, AgentApprovalRequest[]>>({});
  const currentApprovals = pendingApprovals[currentSessionId] ?? [];
  const isAgentWaiting = currentApprovals.length > 0;
  // Other conversations whose agent is waiting for you (announced at the top of the sidebar).
  const approvalsElsewhere = Object.keys(pendingApprovals).filter(id => id !== currentSessionId && pendingApprovals[id].length > 0);
  const anyApprovalPending = Object.values(pendingApprovals).some(list => list.length > 0);
  // The chat's read_page tool asking to share the open page (PLAN.md 1.5).
  const [chatApproval, setChatApproval] = useState<{ sessionId: string; request: ActionApprovalRequest } | null>(null);
  // Approval mode quick switch; INDUS_APPROVAL_MODE, when set, overrides the setting for this launch.
  const [showApprovalMenu, setShowApprovalMenu] = useState(false);
  const approvalOverride = useSettingsStore((s) => s.approvalOverride);
  const settings = useSettingsStore((s) => s.settings);

  function removeApproval(sessionId: string, id?: string) {
    setPendingApprovals(prev => {
      if (!prev[sessionId]) return prev;
      const rest = id ? prev[sessionId].filter(r => r.id !== id) : [];
      const next = { ...prev };
      if (rest.length) next[sessionId] = rest;
      else delete next[sessionId];
      return next;
    });
  }

  function answerApproval(sessionId: string, id: string, decision: ApprovalDecision) {
    window.api?.respondAgentApproval(sessionId, id, decision);
    removeApproval(sessionId, id);
  }

  function finishTakeover(sessionId: string, id: string) {
    window.api?.agentTakeoverDone(sessionId, id);
    removeApproval(sessionId, id);
  }

  /** Brings up the tab a conversation's agent works in (for a takeover). */
  function showAgentTab(sessionId: string) {
    const tabId = getAgentTabs()[sessionId];
    if (tabId && getTabs().some(t => t.id === tabId) && !isClosing(tabId)) activateTab(tabId);
  }

  useEffect(() => {
    const offRequest = window.api?.onAgentApprovalRequest((sessionId, request) => {
      setPendingApprovals(prev => ({ ...prev, [sessionId]: [...(prev[sessionId] ?? []).filter(r => r.id !== request.id), request] }));
      // Make sure it's seen: the sidebar opens; a card for another conversation shows in a banner there.
      setShowAssistant(true);
      if (sessionId === currentSessionIdRef.current) setShowSessionHistory(false);
    });
    const offCleared = window.api?.onAgentApprovalCleared((sessionId, id) => removeApproval(sessionId, id));
    return () => {
      offRequest?.();
      offCleared?.();
    };
  }, []);

  // The wait between steps the planner set for each running agent, and when its current wait ends.
  const [stepDelays, setStepDelays] = useState<Record<string, { ms: number; reason?: string; isDefault?: boolean; waitUntil?: number }>>({});
  const currentStepDelay = isAgentRunning ? stepDelays[currentSessionId] : undefined;
  const [stepDelayNow, setStepDelayNow] = useState(() => Date.now());
  useEffect(() => {
    if (!currentStepDelay?.waitUntil || currentStepDelay.waitUntil <= Date.now()) return;
    const timer = setInterval(() => setStepDelayNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [currentStepDelay?.waitUntil]);
  // Sub-second waits (like the default) would just flash "1s" every step, so they get no countdown.
  const stepWaitLeft = currentStepDelay?.waitUntil && currentStepDelay.ms >= 1000 && !isAgentPaused
    ? Math.ceil((currentStepDelay.waitUntil - stepDelayNow) / 1000)
    : 0;

  // Which tab each conversation's agent works in (sessionId -> tabId). Main picks and tracks
  // it (TabManager.claimAgentTab) and serves the agent's tab bridge itself; this is its copy.
  const agentTabBySession = tabsState.agentTabs;

  const [expandedAgentGroups, setExpandedAgentGroups] = useState<Set<number>>(new Set());

  function toggleAgentGroup(startIndex: number) {
    setExpandedAgentGroups((prev) => {
      const next = new Set(prev);
      if (next.has(startIndex)) {
        next.delete(startIndex);
      } else {
        next.add(startIndex);
      }
      return next;
    });
  }

  // Sidebar resizing state
  const sidebarWidth = useChromeStore((s) => s.sidebarWidth);
  const isResizingSidebar = useChromeStore((s) => s.isResizingSidebar);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isResizingSidebar) {
        const newWidth = window.innerWidth - e.clientX;
        // Clamp width between 250px and 800px
        if (newWidth > 250 && newWidth < 800) {
          useChromeStore.setState({ sidebarWidth: newWidth });
        }
      }
    };

    const handleMouseUp = () => {
      useChromeStore.setState({ isResizingSidebar: false });
    };

    if (isResizingSidebar) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = 'col-resize';
    } else {
      document.body.style.cursor = '';
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
    };
  }, [isResizingSidebar]);

  const handleInputResize = () => {
    if (textareaRef.current) {
      const MAX_HEIGHT = 200;
      textareaRef.current.style.height = 'auto';
      const newHeight = Math.min(textareaRef.current.scrollHeight, MAX_HEIGHT);
      textareaRef.current.style.height = `${newHeight}px`;
      textareaRef.current.style.overflowY = textareaRef.current.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
    }
  };

  /**
   * The tab you're looking at, sent with each chat message. The chat model reads it only
   * through its read_page tool, which asks first when the Approval mode or the page needs it.
   */
  function activeTabForChat(): { url: string; title?: string; webContentsId?: number } | undefined {
    const tab = getTabs().find(t => t.isActive && !isClosing(t.id));
    if (!tab) return undefined;
    const webContentsId = isInternalUrl(tab.url) ? null : getWebContentsIdForTab(tab.id);
    return { url: tab.url, title: tab.title, ...(webContentsId != null ? { webContentsId } : {}) };
  }

  /**
   * Hands a task to the agent. `chatTabHistory` is the conversation from the full-page
   * Chat tab when the task comes from there; otherwise main passes this conversation's chat along.
   */
  function startAgentRun(taskText: string, chatTabHistory?: ChatTurn[]) {
    // The agent drives the regular window; main ignores requests from incognito ones.
    if (IS_INCOGNITO) return;
    const sessionId = currentSessionIdRef.current;
    setShowAssistant(true);
    setShowSessionHistory(false);
    // Auto mode already runs tasks itself, so it stays in Auto; a chat continues as an agent
    // conversation until the run ends (main switches it, and back).
    if (assistantMode === 'chat') setAssistantMode('agent');
    setAgentRunState(sessionId, { paused: false });
    void window.api?.sessions.runTask({ sessionId, text: taskText, mode: assistantMode, ...(chatTabHistory ? { chatContext: chatTabHistory } : {}) });
  }

  /** Continues the open conversation's last run where it stopped (same transcript; PLAN.md 2.7). */
  function handleAgentResumeRun() {
    const sessionId = currentSessionIdRef.current;
    // Main claims the agent's tab when it resumes (TabManager.claimAgentTab).
    setAgentRunState(sessionId, { paused: false });
    window.api?.resumeAgent(sessionId);
  }

  /** Whether the conversation's last answer came from the agent or from chat; null if nothing has answered yet. */
  function lastRoute(messages: ChatMessage[]): 'agent' | 'chat' | null {
    let sawReply = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const { role, text } = messages[i];
      if (role === 'mode') return text === 'agent' ? 'agent' : 'chat';
      if (role === 'agent') return 'agent';
      if (role === 'reply') sawReply = true;
      // A reply with no agent steps between it and its user message was a chat reply.
      else if (role === 'user' && sawReply) return 'chat';
    }
    return sawReply ? 'chat' : null;
  }

  /** Sends the typed message; main gives it to chat or to the agent by the conversation's mode. */
  async function handleAgentSend() {
    const text = chatInput.trim();
    if (!text) return;
    // In Auto, a message sent while this conversation's agent is running is a follow-up for it.
    const toAgent = assistantMode === 'agent' || (assistantMode === 'auto' && isAgentRunning);
    if (!toAgent && isChatLoading) return;

    setChatInput("");
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    const sessionId = currentSessionIdRef.current;
    if (toAgent && !IS_INCOGNITO) {
      // Main claims the agent's tab (the one you're on) when the run starts (TabManager.claimAgentTab).
      setAgentRunState(sessionId, { paused: false });
    }
    const attachedImage = toAgent ? null : imageAttachment.pendingImage;
    if (!toAgent) imageAttachment.clear();
    const result = await window.api?.sessions.send({
      sessionId,
      text,
      mode: assistantMode,
      ...(attachedImage ? { imageUrl: attachedImage.dataUrl } : {}),
      ...(toAgent ? {} : { activeTab: activeTabForChat() }),
    });
    if (result?.error) {
      if (toAgent) setAgentRunState(sessionId, null);
      if (sessionId === currentSessionIdRef.current) setChatInput(prev => prev || text);
      return;
    }
  }

  // Stop / pause / resume act on the open conversation's agent only.
  function handleAgentStop() {
    window.api?.stopAgent(currentSessionId);
    setAgentRunState(currentSessionId, null);
    setAgentCursor(null);
  }

  function handleAgentPause() {
    window.api?.pauseAgent(currentSessionId);
    setAgentRunState(currentSessionId, { paused: true });
  }

  function handleAgentResume() {
    window.api?.resumeAgent(currentSessionId);
    setAgentRunState(currentSessionId, { paused: false });
  }

  useEffect(() => {
    const cleanup = window.api?.onAgentCursorFlash((_event: any, sessionId: string, pos: { x: number; y: number }) => {
      // Only meaningful over the tab you're looking at.
      const tabId = getAgentTabs()[sessionId];
      if (getTabs().find(t => t.id === tabId)?.isActive) setAgentCursor({ x: pos.x, y: pos.y });
    });
    return () => cleanup?.();
  }, []);

  // Main records the run's messages and status in the session; this only ends the live parts.
  useEffect(() => {
    const cleanup = window.api?.onAgentDone((_event: any, sessionId: string) => {
      setAgentRunState(sessionId, null);
      removeApproval(sessionId);
      if (sessionId === currentSessionIdRef.current) setAgentCursor(null);
    });
    return () => cleanup?.();
  }, []);

  useEffect(() => {
    const cleanup = window.api?.onAgentTip((_event: any, sessionId: string, tip: { id: string; auto: boolean; description: string; text: string }) => {
      if (sessionId !== currentSessionIdRef.current) return;
      setReceivedTips(prev => [...prev.filter(t => t.id !== tip.id), tip]);
    });
    return () => cleanup?.();
  }, []);

  useEffect(() => {
    const cleanupDelay = window.api?.onAgentStepDelay((_event: any, sessionId: string, delay: { ms: number; reason?: string; isDefault?: boolean } | null) => {
      setStepDelays(prev => {
        const { [sessionId]: _old, ...rest } = prev;
        return delay ? { ...rest, [sessionId]: delay } : rest;
      });
    });
    const cleanupWait = window.api?.onAgentStepWait((_event: any, sessionId: string, wait: { ms: number }) => {
      const waitUntil = Date.now() + wait.ms;
      setStepDelayNow(Date.now());
      setStepDelays(prev => prev[sessionId] ? { ...prev, [sessionId]: { ...prev[sessionId], waitUntil } } : prev);
    });
    return () => {
      cleanupDelay?.();
      cleanupWait?.();
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages, currentApprovals.length, chatApproval]);

  return (
    <div className={`app-container dark${IS_INCOGNITO ? " incognito" : ""}`}>
      {/* Agent click cursor flash */}
      {agentCursor && (
        <OverlayPortal slot="agent-cursor" margin={0}>
          <img
            src={cursorIcon}
            className="agent-cursor-indicator"
            style={{ left: agentCursor.x, top: agentCursor.y }}
          />
        </OverlayPortal>
      )}
      <MouseCoords />
      <InteractionShield />
      <ContextMenuHost />

      <TabStrip />

      <Toolbar
        agentButton={
            <button
              className={`icon-button agent-button ${showAssistant ? "active" : ""}`}
              title={anyApprovalPending ? "Agent: waiting for you" : "Agent"}
              onClick={() => setShowAssistant(!showAssistant)}
            >
              <img src={logo} alt="" className="assistant-icon" />Agent
              {anyApprovalPending && !showAssistant && <span className="agent-button-badge" aria-label="Waiting for you" />}
            </button>
        }
      />

      {/* Page area */}
      <div className="webview-container">
        <PageArea onStartAgentTask={startAgentRun} />
        <DevToolsPanels sidebarOpen={showAssistant} />

        {showAssistant && !IS_INCOGNITO && (
          <div 
            className="assistant-sidebar" 
            style={{ width: `${sidebarWidth}px` }}
          >
            <div
              className="sidebar-resizer"
              onMouseDown={(e) => {
                e.preventDefault();
                useChromeStore.setState({ isResizingSidebar: true });
              }}
            />
            <div className="assistant-sidebar-top">
              <span className="assistant-sidebar-title">{ASSISTANT_MODE_LABELS[assistantMode]}</span>
              <div className="assistant-sidebar-top-actions">
                <button
                  type="button"
                  className="assistant-icon-btn"
                  title="New session"
                  aria-label="New session"
                  onClick={startNewSidebarSession}
                >
                  <span className="material-symbols-outlined">edit_square</span>
                </button>
                <button
                  type="button"
                  className={`assistant-icon-btn${showSessionHistory ? ' active' : ''}`}
                  title="Session history"
                  aria-label="Session history"
                  onClick={() => setShowSessionHistory(v => !v)}
                >
                  <span className="material-symbols-outlined">history</span>
                </button>
              </div>
            </div>
            {approvalsElsewhere.length > 0 && (() => {
              const waiting = sidebarSessions.find(s => s.id === approvalsElsewhere[0]);
              const label = approvalsElsewhere.length > 1
                ? `${approvalsElsewhere.length} agent tasks are waiting for you`
                : `"${waiting?.title ?? 'Another task'}" is waiting for you`;
              return (
                <div className="approval-elsewhere-banner" role="status">
                  <span className="material-symbols-outlined">front_hand</span>
                  <span className="approval-elsewhere-text" title={label}>{label}</span>
                  {waiting && (
                    <button type="button" className="task-suggestion-button" onClick={() => openSidebarSession(waiting)}>
                      Open
                    </button>
                  )}
                </div>
              );
            })()}
            {showAgentPanels && receivedTips.length > 0 && (
              <div className="agent-notepad">
                <button
                  type="button"
                  className="agent-notepad-toggle"
                  onClick={() => setIsTipsOpen(open => !open)}
                  aria-expanded={isTipsOpen}
                >
                  <span className="material-symbols-outlined agent-notepad-icon">lightbulb</span>
                  <span className="agent-notepad-title">Received tips</span>
                  <span className="agent-notepad-count">{receivedTips.length}</span>
                  <span className={`agent-group-chevron${isTipsOpen ? ' agent-group-chevron-expanded' : ''}`}>
                    <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                      <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                </button>
                {isTipsOpen && (
                  <div className="agent-notepad-list">
                    {receivedTips.map(tip => {
                      const isOpen = expandedTips.has(tip.id);
                      return (
                        <button
                          key={tip.id}
                          type="button"
                          className={`agent-note${isOpen ? ' agent-note-open' : ''}`}
                          onClick={() => setExpandedTips(prev => {
                            const next = new Set(prev);
                            if (!next.delete(tip.id)) next.add(tip.id);
                            return next;
                          })}
                          aria-expanded={isOpen}
                        >
                          <span className="agent-note-text">
                            <span className="agent-tip-source">{tip.auto ? 'Auto-sent' : 'Requested'}</span>
                            {isOpen ? tip.text : tip.description}
                          </span>
                          <span className={`agent-group-chevron${isOpen ? ' agent-group-chevron-expanded' : ''}`}>
                            <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                              <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {showAgentPanels && currentChecklist.length > 0 && (
              <div className="agent-notepad agent-checklist">
                <button
                  type="button"
                  className="agent-notepad-toggle"
                  onClick={() => setIsChecklistOpen(open => !open)}
                  aria-expanded={isChecklistOpen}
                >
                  <span className="material-symbols-outlined agent-notepad-icon">checklist</span>
                  <span className="agent-notepad-title">Checklist</span>
                  <span className="agent-notepad-count">{currentChecklist.filter(item => item.done).length}/{currentChecklist.length}</span>
                  <span className="agent-notepad-preview">
                    {!isChecklistOpen ? (currentChecklist.find(item => !item.done)?.text ?? 'All done') : ''}
                  </span>
                  <span className={`agent-group-chevron${isChecklistOpen ? ' agent-group-chevron-expanded' : ''}`}>
                    <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                      <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                </button>
                {isChecklistOpen && (
                  <ul className="agent-checklist-list">
                    {currentChecklist.map((item, i) => (
                      <li key={i} className={`agent-checklist-item${item.done ? ' agent-checklist-item-done' : ''}`}>
                        <span className="material-symbols-outlined">{item.done ? 'check_box' : 'check_box_outline_blank'}</span>
                        <span>{item.text}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {showAgentPanels && agentNotes.trim() && (() => {
              const notes = agentNotes
                .split('\n')
                .map(line => line.replace(/^\s*[-*•]\s*/, '').trim())
                .filter(Boolean);
              return (
                <div className={`agent-notepad${notepadFlash ? ' agent-notepad-flash' : ''}`}>
                  <button
                    type="button"
                    className="agent-notepad-toggle"
                    onClick={() => setIsNotepadOpen(open => !open)}
                    aria-expanded={isNotepadOpen}
                  >
                    <span className="material-symbols-outlined agent-notepad-icon">sticky_note_2</span>
                    <span className="agent-notepad-title">Notepad</span>
                    <span className="agent-notepad-count">{notes.length}</span>
                    <span className="agent-notepad-preview">
                      {!isNotepadOpen ? notes[notes.length - 1] : ''}
                    </span>
                    <span className={`agent-group-chevron${isNotepadOpen ? ' agent-group-chevron-expanded' : ''}`}>
                      <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                        <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                  </button>
                  {isNotepadOpen && (
                    <div className="agent-notepad-list">
                      {notes.map((note, i) => {
                        const isOpen = expandedNotes.has(i);
                        return (
                          <button
                            key={i}
                            type="button"
                            className={`agent-note${isOpen ? ' agent-note-open' : ''}`}
                            onClick={() => setExpandedNotes(prev => {
                              const next = new Set(prev);
                              if (!next.delete(i)) next.add(i);
                              return next;
                            })}
                            aria-expanded={isOpen}
                          >
                            <span className="agent-note-text">{note}</span>
                            <span className={`agent-group-chevron${isOpen ? ' agent-group-chevron-expanded' : ''}`}>
                              <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                                <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                              </svg>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}
            {showSessionHistory ? (
              <div className="assistant-session-history">
                {sidebarSessions.filter(s => s.mode === assistantMode).length === 0 ? (
                  <div className="assistant-session-empty">No {ASSISTANT_MODE_LABELS[assistantMode].toLowerCase()} sessions yet.</div>
                ) : (
                  sidebarSessions
                    .filter(s => s.mode === assistantMode)
                    .map(session => (
                      <div
                        key={session.id}
                        className={`assistant-session-item${session.id === currentSessionId ? ' active' : ''}`}
                        onClick={() => openSidebarSession(session)}
                      >
                        {pendingApprovals[session.id]?.length ? (
                          <span className="material-symbols-outlined assistant-session-approval" title="Waiting for you">front_hand</span>
                        ) : runningAgents[session.id] && (
                          <span
                            className={`assistant-session-running${runningAgents[session.id].paused ? ' paused' : ''}`}
                            title={runningAgents[session.id].paused ? 'Agent paused' : 'Agent running'}
                          />
                        )}
                        <span className="assistant-session-title">{session.title}</span>
                        <span className="assistant-session-date">{formatSessionDate(session.updatedAt)}</span>
                        <button
                          type="button"
                          className="assistant-session-delete"
                          onClick={(e) => { e.stopPropagation(); deleteSidebarSession(session.id); }}
                          aria-label="Delete session"
                        >
                          ×
                        </button>
                      </div>
                    ))
                )}
              </div>
            ) : (
            <div className="assistant-messages">
              {chatMessages.length === 0 ? (
                <div className="assistant-empty-state">
                  <img src={logo} alt="Agent" className="agent-logo-large" />
                  <h2>{ASSISTANT_MODE_LABELS[assistantMode]}</h2>
                </div>
              ) : (
                (() => {
                  type AgentBlock = { kind: 'agent-group'; startIndex: number; items: ChatMessage[] };
                  type SingleBlock = { kind: 'single'; index: number; msg: ChatMessage };
                  const blocks: (AgentBlock | SingleBlock)[] = [];

                  chatMessages.forEach((msg, i) => {
                    if (msg.role === 'agent') {
                      const last = blocks[blocks.length - 1];
                      if (last && last.kind === 'agent-group') {
                        last.items.push(msg);
                      } else {
                        blocks.push({ kind: 'agent-group', startIndex: i, items: [msg] });
                      }
                    } else {
                      blocks.push({ kind: 'single', index: i, msg });
                    }
                  });

                  return blocks.map((block, blockIndex) => {
                    if (block.kind === 'single') {
                      const { index: i, msg } = block;
                      if (msg.role === 'user') {
                        return (
                          <div key={i} className="chat-message chat-message-user">
                            <span className="chat-bubble">{msg.text}</span>
                          </div>
                        );
                      }
                      if (msg.role === 'reply') {
                        return (
                          <div key={i} className="chat-message chat-message-reply">
                            <div className="chat-reply-header">
                              <img src={logo} alt="Indus" className="agent-action-logo" />
                            </div>
                            <div className="chat-bubble chat-bubble-reply markdown-content">
                              <ReactMarkdown>{msg.text}</ReactMarkdown>
                            </div>
                          </div>
                        );
                      }
                      if (msg.role === 'mode') {
                        const toAgent = msg.text === 'agent';
                        return (
                          <div key={i} className="chat-mode-switch" role="separator">
                            <span className="material-symbols-outlined">{toAgent ? 'smart_toy' : 'chat_bubble'}</span>
                            Switched to {toAgent ? 'Agent' : 'Chat'}
                          </div>
                        );
                      }
                      if (msg.role === 'view') {
                        const view = msg.text === 'visual'
                          ? { icon: 'visibility', label: 'Viewing screenshots', title: 'The agent sees a labelled screenshot every step' }
                          : msg.text === 'screenshot'
                            ? { icon: 'photo_camera', label: 'Taking a screenshot', title: 'The agent asked to see the page once' }
                            : { icon: 'code', label: 'Reading the page (DOM)', title: 'The agent reads a text snapshot of the page, no screenshots' };
                        return (
                          <div key={i} className={`chat-view-switch chat-view-switch-${msg.text}`} role="separator" title={view.title}>
                            <span className="material-symbols-outlined">{view.icon}</span>
                            {view.label}
                          </div>
                        );
                      }
                      // Saved conversations from before the supervisor was removed may still hold its notices.
                      if ((msg.role as string) === 'supervisor') return null;
                      return (
                        <div key={i} className="chat-message chat-message-warning">
                          <div className={`chat-notice chat-notice-warning${!toggledNotices.has(i) ? '' : ' chat-notice-collapsed'}`}>
                              <button
                                type="button"
                                className="chat-notice-label"
                                onClick={() => toggleNotice(i)}
                                aria-expanded={!toggledNotices.has(i)}
                              >
                                <span className="material-symbols-outlined">error</span>
                                Warning
                                <span className={`agent-group-chevron${!toggledNotices.has(i) ? ' agent-group-chevron-expanded' : ''}`}>
                                  <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                                    <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                                  </svg>
                                </span>
                              </button>
                              {!toggledNotices.has(i) && <span className="chat-notice-text">{msg.text}</span>}
                            </div>
                        </div>
                      );
                    }

                    const isExpanded = expandedAgentGroups.has(block.startIndex);
                    // Paused or waiting for you isn't "working".
                    const isActiveGroup = isAgentRunning && !isAgentPaused && !isAgentWaiting && blockIndex === blocks.length - 1;
                    const currentStep = block.items[block.items.length - 1];

                    return (
                      <div key={`group-${block.startIndex}`} className="agent-action-item">
                        <div className="agent-action-header">
                          <img src={logo} alt="Indus" className="agent-action-logo" />
                        </div>
                        <button
                          type="button"
                          className="agent-group-toggle"
                          onClick={() => toggleAgentGroup(block.startIndex)}
                          aria-expanded={isExpanded}
                        >
                          <span className={`agent-action-dot${isActiveGroup ? ' agent-action-dot-active' : ''}`} />
                          <span className="agent-group-summary markdown-content">
                            <ReactMarkdown>{currentStep.text}</ReactMarkdown>
                          </span>
                          <span className={`agent-group-chevron${isExpanded ? ' agent-group-chevron-expanded' : ''}`}>
                            <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                              <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </span>
                        </button>
                        {isExpanded && (
                          <div className="agent-action-steps">
                            {block.items.map((item, j) => (
                              <div key={j} className="agent-action-step">
                                <div className="agent-action-line-wrap">
                                  <div className="agent-action-dot" />
                                  {j < block.items.length - 1 && <div className="agent-action-connector" />}
                                </div>
                                <div className="agent-action-text markdown-content">
                                  <ReactMarkdown>{item.text}</ReactMarkdown>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  });
                })()
              )}
              {chatStreamingReply !== null && (
                <div className="chat-message chat-message-reply">
                  <div className="chat-reply-header">
                    <img src={logo} alt="Indus" className="agent-action-logo" />
                  </div>
                  <div className="chat-bubble chat-bubble-reply markdown-content">
                    <ReactMarkdown>{chatStreamingReply}</ReactMarkdown>
                  </div>
                </div>
              )}
              {currentApprovals.map(request => request.kind === 'action' ? (
                <ApprovalCard
                  key={request.id}
                  request={request}
                  title={request.alwaysOn ? 'Approval needed (always asked)' : 'Approval needed'}
                  onDecide={decision => answerApproval(currentSessionId, request.id, decision)}
                />
              ) : (
                <TakeoverCard
                  key={request.id}
                  request={request}
                  onDone={() => finishTakeover(currentSessionId, request.id)}
                  onShowTab={agentTabBySession[currentSessionId] ? () => showAgentTab(currentSessionId) : undefined}
                />
              ))}
              {chatApproval && chatApproval.sessionId === currentSessionId && (
                <ApprovalCard
                  request={chatApproval.request}
                  title="Share this page with the chat?"
                  onDecide={decision => {
                    window.api?.sessions.respondChatApproval(chatApproval.sessionId, chatApproval.request.id, decision);
                    setChatApproval(null);
                  }}
                />
              )}
              {isChatLoading && chatStreamingReply === null && !(chatApproval && chatApproval.sessionId === currentSessionId) && (
                <div className="chat-message chat-message-reply">
                  <span className="chat-bubble chat-bubble-reply chat-bubble-loading">{chatLoadingText}</span>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>
            )}

            <div className="assistant-input-container">
              {!isAgentRunning && currentSummary?.resumable && (
                <div className="agent-control-row">
                  <button
                    type="button"
                    className="agent-resume-button"
                    onClick={handleAgentResumeRun}
                    title="Continue the last run where it stopped"
                  >
                    <img src={playIcon} alt="" />
                    Resume
                  </button>
                </div>
              )}
              {isAgentRunning && (
                <div className="agent-control-row">
                  {isAgentWaiting ? (
                    // The run is held by the card above; Pause / Resume would mean nothing until it's answered.
                    <div className="agent-waiting-chip">
                      <span className="material-symbols-outlined">front_hand</span>
                      {currentApprovals[0].kind === 'takeover' ? 'Paused: your turn' : 'Paused: waiting for your approval'}
                    </div>
                  ) : (
                  <button
                    className="agent-control-button"
                    onClick={isAgentPaused ? handleAgentResume : handleAgentPause}
                    title={isAgentPaused ? "Resume" : "Pause"}
                  >
                    <img src={isAgentPaused ? playIcon : pauseIcon} alt={isAgentPaused ? "Resume" : "Pause"} />
                  </button>
                  )}
                  {currentStepDelay && !isAgentWaiting && (
                    <div
                      className={`agent-step-delay-chip${stepWaitLeft > 0 ? ' agent-step-delay-chip-waiting' : ''}`}
                      title={currentStepDelay.isDefault
                        ? 'Default wait between agent steps'
                        : currentStepDelay.reason ? `Set by the planner: ${currentStepDelay.reason}` : 'Set by the planner'}
                    >
                      <span className="material-symbols-outlined">timer</span>
                      {stepWaitLeft > 0
                        ? `Next step in ${stepWaitLeft}s`
                        : `${+(currentStepDelay.ms / 1000).toFixed(1)}s between steps${currentStepDelay.isDefault ? ' (default)' : ''}`}
                    </div>
                  )}
                </div>
              )}
              {assistantMode !== 'agent' && imageAttachment.pendingImage && (
                <div className="pending-attachment-chip">
                  <img
                    src={imageAttachment.pendingImage.dataUrl}
                    alt={imageAttachment.pendingImage.name}
                    className="pending-attachment-thumb"
                  />
                  <span className="pending-attachment-name">{imageAttachment.pendingImage.name}</span>
                  <button
                    type="button"
                    className="pending-attachment-remove"
                    onClick={imageAttachment.clear}
                    aria-label="Remove attachment"
                  >
                    ×
                  </button>
                </div>
              )}
              {assistantMode !== 'agent' && imageAttachment.error && (
                <div className="pending-attachment-error">{imageAttachment.error}</div>
              )}
              <div className="assistant-input-row">
                <textarea
                  ref={textareaRef}
                  placeholder={assistantMode === 'agent' ? "Assign any task..." : assistantMode === 'auto' ? "Ask anything or assign a task..." : "Ask anything..."} 
                  className="assistant-text-input"
                  autoFocus
                  rows={1}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onInput={handleInputResize}
                  onPaste={assistantMode !== 'agent' ? imageAttachment.handlePaste : undefined}
                  onDrop={assistantMode !== 'agent' ? imageAttachment.handleDrop : undefined}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleAgentSend();
                    }
                  }}
                  style={{
                    minHeight: '40px',
                    padding: '10px 14px',
                    fontSize: '14px',
                    resize: 'none',
                    overflowY: 'hidden'
                  }}
                />
                {isAgentRunning ? (
                  <button className="agent-stop-button" onClick={handleAgentStop} title="Stop">
                    <img src={stopIcon} alt="Stop" />
                  </button>
                ) : (
                  <button
                    className="assistant-send-button"
                    onClick={handleAgentSend}
                    disabled={!(assistantMode === 'agent' || (assistantMode === 'auto' && isAgentRunning)) && isChatLoading}
                  >
                    ➤
                  </button>
                )}
              </div>
              <div className="assistant-input-footer">
                {assistantMode !== 'agent' && (
                  <>
                    <input {...imageAttachment.fileInputProps} />
                    <button
                      type="button"
                      className="assistant-attach-button"
                      title="Attach image"
                      onClick={imageAttachment.pick}
                    >
                      <span>📎</span>
                    </button>
                  </>
                )}

                <div style={{ position: 'relative' }}>
                  <button 
                    className="assistant-mode-button" 
                    onClick={() => setShowAssistantMenu(!showAssistantMenu)}
                  >
                    {ASSISTANT_MODE_LABELS[assistantMode]}
                    <span className="dropdown-icon" aria-hidden="true">
                      <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                        <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                  </button>
                  
                  {showAssistantMenu && (
                    <div className="assistant-mode-menu">
                      {(['auto', 'agent', 'chat'] as const).map(mode => (
                        <div
                          key={mode}
                          className="assistant-mode-item"
                          title={mode === 'auto' ? 'Chat that hands browser tasks to the agent, then comes back' : undefined}
                          onClick={() => { setAssistantMode(mode); setShowAssistantMenu(false); }}
                        >
                          {ASSISTANT_MODE_LABELS[mode]}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {(() => {
                  const approvalMode = approvalOverride ?? settings?.approvalMode ?? 'balanced';
                  return (
                    <div className="approval-mode-anchor">
                      <button
                        type="button"
                        className="assistant-mode-button approval-mode-button"
                        title={approvalOverride
                          ? `Approval mode: ${APPROVAL_MODE_INFO[approvalMode].label} (set by INDUS_APPROVAL_MODE for this launch)`
                          : `Approval mode: ${APPROVAL_MODE_INFO[approvalMode].label}. ${APPROVAL_MODE_INFO[approvalMode].detail}`}
                        disabled={!!approvalOverride}
                        onClick={() => setShowApprovalMenu(open => !open)}
                      >
                        <span className="material-symbols-outlined">verified_user</span>
                        {APPROVAL_MODE_INFO[approvalMode].label}
                        <span className="dropdown-icon" aria-hidden="true">
                          <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                            <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </span>
                      </button>
                      {showApprovalMenu && (
                        <div className="assistant-mode-menu approval-mode-menu">
                          <div className="approval-mode-menu-title">Approval mode</div>
                          {APPROVAL_MODE_ORDER.map(mode => (
                            <div
                              key={mode}
                              className={`assistant-mode-item approval-mode-item${mode === approvalMode ? ' selected' : ''}`}
                              onClick={() => {
                                void window.api?.updateSettings({ approvalMode: mode });
                                setShowApprovalMenu(false);
                              }}
                            >
                              <div className="approval-mode-item-label">
                                {APPROVAL_MODE_INFO[mode].label}
                                {mode === approvalMode && <span className="material-symbols-outlined">check</span>}
                              </div>
                              <div className="approval-mode-item-detail">{APPROVAL_MODE_INFO[mode].detail}</div>
                            </div>
                          ))}
                          <div className="approval-mode-menu-note">{APPROVAL_MODE_ALWAYS_ON}</div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default App;
