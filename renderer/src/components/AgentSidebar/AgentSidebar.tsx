import { useEffect, useRef, useState } from "react";
import AgentPanels from "./AgentPanels";
import SessionList from "./SessionList";
import Conversation from "./Conversation";
import Composer from "./Composer";
import { useLoadingText } from "../../hooks/useLoadingText";
import { useImageAttachment } from "../../hooks/useImageAttachment";
import { IS_INCOGNITO } from "../../lib/windowConfig";
import { useChromeStore } from "../../stores/chromeStore";
import { ASSISTANT_MODE_LABELS, lastRoute, openSidebarSession, startNewSidebarSession, useSessionsStore } from "../../stores/sessionsStore";

const NO_APPROVALS: AgentApprovalRequest[] = [];

/**
 * The agent / chat sidebar. Always mounted (drawn only while open, never in incognito
 * windows), so what's typed or attached, and which panels are open, survive closing it.
 */
export default function AgentSidebar() {
  const showAssistant = useSessionsStore((s) => s.showAssistant);
  const showSessionHistory = useSessionsStore((s) => s.showSessionHistory);
  const assistantMode = useSessionsStore((s) => s.assistantMode);
  const summaries = useSessionsStore((s) => s.summaries);
  const currentSessionId = useSessionsStore((s) => s.currentSessionId);
  const chatMessages = useSessionsStore((s) => s.chatMessages);
  const pendingApprovals = useSessionsStore((s) => s.pendingApprovals);
  const chatApproval = useSessionsStore((s) => s.chatApproval);
  const isChatLoading = useSessionsStore((s) => !!s.summaries[s.currentSessionId]?.chatBusy);
  const currentStepDelay = useSessionsStore((s) => (s.runningAgents[s.currentSessionId] ? s.stepDelays[s.currentSessionId] : undefined));
  const sidebarWidth = useChromeStore((s) => s.sidebarWidth);
  const isResizingSidebar = useChromeStore((s) => s.isResizingSidebar);

  const [isChecklistOpen, setIsChecklistOpen] = useState(true);
  const [isNotepadOpen, setIsNotepadOpen] = useState(false);
  const [isTipsOpen, setIsTipsOpen] = useState(false);
  const [showAssistantMenu, setShowAssistantMenu] = useState(false);
  // Approval mode quick switch; INDUS_APPROVAL_MODE, when set, overrides the setting for this launch.
  const [showApprovalMenu, setShowApprovalMenu] = useState(false);
  const chatLoadingText = useLoadingText(isChatLoading);
  const imageAttachment = useImageAttachment();
  const chatEndRef = useRef<HTMLDivElement>(null);

  const sidebarSessions = Object.values(summaries).sort((a, b) => b.updatedAt - a.updatedAt);
  const currentApprovals = pendingApprovals[currentSessionId] ?? NO_APPROVALS;
  // Other conversations whose agent is waiting for you (announced at the top of the sidebar).
  const approvalsElsewhere = Object.keys(pendingApprovals).filter(id => id !== currentSessionId && pendingApprovals[id].length > 0);
  // The notepad and tips belong to the agent, so they show only while the conversation is on the agent's side.
  const showAgentPanels = !showSessionHistory
    && (assistantMode === 'agent' || (assistantMode === 'auto' && lastRoute(chatMessages) === 'agent'));

  // The step-wait countdown ticks while a wait runs.
  useEffect(() => {
    if (!currentStepDelay?.waitUntil || currentStepDelay.waitUntil <= Date.now()) return;
    const timer = setInterval(() => useSessionsStore.setState({ stepDelayNow: Date.now() }), 250);
    return () => clearInterval(timer);
  }, [currentStepDelay?.waitUntil]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages, currentApprovals.length, chatApproval]);

  // Resizing by the left edge.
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

  if (!showAssistant || IS_INCOGNITO) return null;

  const waiting = approvalsElsewhere.length > 0 ? sidebarSessions.find(s => s.id === approvalsElsewhere[0]) : undefined;
  const waitingLabel = approvalsElsewhere.length > 1
    ? `${approvalsElsewhere.length} agent tasks are waiting for you`
    : `"${waiting?.title ?? 'Another task'}" is waiting for you`;

  return (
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
            onClick={() => useSessionsStore.setState(s => ({ showSessionHistory: !s.showSessionHistory }))}
          >
            <span className="material-symbols-outlined">history</span>
          </button>
        </div>
      </div>
      {approvalsElsewhere.length > 0 && (
        <div className="approval-elsewhere-banner" role="status">
          <span className="material-symbols-outlined">front_hand</span>
          <span className="approval-elsewhere-text" title={waitingLabel}>{waitingLabel}</span>
          {waiting && (
            <button type="button" className="task-suggestion-button" onClick={() => openSidebarSession(waiting)}>
              Open
            </button>
          )}
        </div>
      )}
      {showAgentPanels && (
        <AgentPanels
          isTipsOpen={isTipsOpen}
          onToggleTips={() => setIsTipsOpen(open => !open)}
          isChecklistOpen={isChecklistOpen}
          onToggleChecklist={() => setIsChecklistOpen(open => !open)}
          isNotepadOpen={isNotepadOpen}
          onToggleNotepad={() => setIsNotepadOpen(open => !open)}
        />
      )}
      {showSessionHistory ? (
        <SessionList sessions={sidebarSessions} />
      ) : (
        <Conversation endRef={chatEndRef} loadingText={chatLoadingText} />
      )}

      <Composer
        imageAttachment={imageAttachment}
        showAssistantMenu={showAssistantMenu}
        setShowAssistantMenu={setShowAssistantMenu}
        showApprovalMenu={showApprovalMenu}
        setShowApprovalMenu={setShowApprovalMenu}
      />
    </div>
  );
}
