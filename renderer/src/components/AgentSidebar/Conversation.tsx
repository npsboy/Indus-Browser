import { useState, type ReactNode, type RefObject } from "react";
import ReactMarkdown from "react-markdown";
import logo from "../../assets/logos/Logo-Orange.png";
import Chevron from "./Chevron";
import { ApprovalCard, TakeoverCard } from "../ApprovalCard";
import { useTabsStore } from "../../stores/tabsStore";
import {
  ASSISTANT_MODE_LABELS, answerApproval, answerChatApproval, finishTakeover, showAgentTab, toggled, useSessionsStore,
} from "../../stores/sessionsStore";

const NO_APPROVALS: AgentApprovalRequest[] = [];

type ConversationProps = {
  /** Scrolled into view as messages arrive (AgentSidebar). */
  endRef: RefObject<HTMLDivElement | null>;
  loadingText: string;
};

/** An agent line is `action → result` (the result is optional); status notices have no arrow. */
export function AgentFeedLine({ text }: { text: string }) {
  const arrow = text.indexOf(' → ');
  return (
    <div className="agent-feed-line">
      {arrow === -1 ? text : (
        <>
          {text.slice(0, arrow)}
          <span className="agent-feed-result">{text.slice(arrow)}</span>
        </>
      )}
    </div>
  );
}

/** A run of agent narration and action lines, which the user can fold away. */
export function AgentFeedGroup({ actions, collapsed, onToggle, children }: { actions: number; collapsed: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className="agent-feed-group">
      <button type="button" className="agent-feed-group-toggle" onClick={onToggle} aria-expanded={!collapsed}>
        <span className="agent-feed-group-label">{actions === 1 ? '1 step' : `${actions} steps`}</span>
        <Chevron expanded={!collapsed} />
      </button>
      {!collapsed && <div className="agent-feed-group-body">{children}</div>}
    </div>
  );
}

/** The open conversation: messages (a flat feed of agent narration and action lines), the reply being written, approval cards. */
export default function Conversation({ endRef, loadingText }: ConversationProps) {
  const chatMessages = useSessionsStore((s) => s.chatMessages);
  const assistantMode = useSessionsStore((s) => s.assistantMode);
  const currentSessionId = useSessionsStore((s) => s.currentSessionId);
  const toggledNotices = useSessionsStore((s) => s.toggledNotices);
  const currentApprovals = useSessionsStore((s) => s.pendingApprovals[s.currentSessionId] ?? NO_APPROVALS);
  const chatApproval = useSessionsStore((s) => s.chatApproval);
  const chatStreamingReply = useSessionsStore((s) => s.chatStreams[s.currentSessionId] ?? null);
  const isChatLoading = useSessionsStore((s) => !!s.summaries[s.currentSessionId]?.chatBusy);
  const hasAgentTab = useTabsStore((s) => !!s.tabsState.agentTabs[currentSessionId]);

  // Folded feed groups, keyed by session and the index of the group's first message.
  const [foldedGroups, setFoldedGroups] = useState<Set<string>>(() => new Set());
  const toggleGroup = (key: string) => setFoldedGroups(prev => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const toggleNotice = (index: number) => useSessionsStore.setState(s => ({ toggledNotices: toggled(s.toggledNotices, index) }));

  return (
    <div className="assistant-messages">
      {chatMessages.length === 0 ? (
        <div className="assistant-empty-state">
          <img src={logo} alt="Agent" className="agent-logo-large" />
          <h2>{ASSISTANT_MODE_LABELS[assistantMode]}</h2>
        </div>
      ) : (
        chatMessages.map((msg, i) => {
          const inFeed = (m: { role: string } | undefined) => m?.role === 'narration' || m?.role === 'agent';
          if (inFeed(msg)) {
            // Only the first message of a run of narration and action lines renders the group.
            if (inFeed(chatMessages[i - 1])) return null;
            let end = i;
            while (inFeed(chatMessages[end + 1])) end++;
            const run = chatMessages.slice(i, end + 1);
            const key = `${currentSessionId}:${i}`;
            return (
              <AgentFeedGroup
                key={i}
                actions={run.filter(m => m.role === 'agent').length}
                collapsed={foldedGroups.has(key)}
                onToggle={() => toggleGroup(key)}
              >
                {run.map((m, j) => m.role === 'narration'
                  ? <div key={j} className="agent-narration">{m.text}</div>
                  : <AgentFeedLine key={j} text={m.text} />)}
              </AgentFeedGroup>
            );
          }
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
                    <Chevron expanded={!toggledNotices.has(i)} />
                  </button>
                  {!toggledNotices.has(i) && <span className="chat-notice-text">{msg.text}</span>}
                </div>
            </div>
          );
        })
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
          onShowTab={hasAgentTab ? () => showAgentTab(currentSessionId) : undefined}
        />
      ))}
      {chatApproval && chatApproval.sessionId === currentSessionId && (
        <ApprovalCard
          request={chatApproval.request}
          title="Share this page with the chat?"
          onDecide={answerChatApproval}
        />
      )}
      {isChatLoading && chatStreamingReply === null && !(chatApproval && chatApproval.sessionId === currentSessionId) && (
        <div className="chat-message chat-message-reply">
          <span className="chat-bubble chat-bubble-reply chat-bubble-loading">{loadingText}</span>
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}
