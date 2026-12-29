import type { RefObject } from "react";
import ReactMarkdown from "react-markdown";
import logo from "../../assets/logos/Logo-Orange.png";
import Chevron from "./Chevron";
import { ApprovalCard, TakeoverCard } from "../ApprovalCard";
import { useTabsStore } from "../../stores/tabsStore";
import {
  ASSISTANT_MODE_LABELS, answerApproval, answerChatApproval, finishTakeover, showAgentTab, toggled, useSessionsStore, type ChatMessage,
} from "../../stores/sessionsStore";

const NO_APPROVALS: AgentApprovalRequest[] = [];

type ConversationProps = {
  /** Scrolled into view as messages arrive (AgentSidebar). */
  endRef: RefObject<HTMLDivElement | null>;
  loadingText: string;
};

/** The open conversation: messages (agent steps grouped), the reply being written, approval cards. */
export default function Conversation({ endRef, loadingText }: ConversationProps) {
  const chatMessages = useSessionsStore((s) => s.chatMessages);
  const assistantMode = useSessionsStore((s) => s.assistantMode);
  const currentSessionId = useSessionsStore((s) => s.currentSessionId);
  const toggledNotices = useSessionsStore((s) => s.toggledNotices);
  const expandedAgentGroups = useSessionsStore((s) => s.expandedAgentGroups);
  const isAgentRunning = useSessionsStore((s) => !!s.runningAgents[s.currentSessionId]);
  const isAgentPaused = useSessionsStore((s) => !!s.runningAgents[s.currentSessionId]?.paused);
  const currentApprovals = useSessionsStore((s) => s.pendingApprovals[s.currentSessionId] ?? NO_APPROVALS);
  const chatApproval = useSessionsStore((s) => s.chatApproval);
  const chatStreamingReply = useSessionsStore((s) => s.chatStreams[s.currentSessionId] ?? null);
  const isChatLoading = useSessionsStore((s) => !!s.summaries[s.currentSessionId]?.chatBusy);
  const hasAgentTab = useTabsStore((s) => !!s.tabsState.agentTabs[currentSessionId]);
  const isAgentWaiting = currentApprovals.length > 0;

  const toggleNotice = (index: number) => useSessionsStore.setState(s => ({ toggledNotices: toggled(s.toggledNotices, index) }));
  const toggleAgentGroup = (startIndex: number) => useSessionsStore.setState(s => ({ expandedAgentGroups: toggled(s.expandedAgentGroups, startIndex) }));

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

  return (
    <div className="assistant-messages">
      {chatMessages.length === 0 ? (
        <div className="assistant-empty-state">
          <img src={logo} alt="Agent" className="agent-logo-large" />
          <h2>{ASSISTANT_MODE_LABELS[assistantMode]}</h2>
        </div>
      ) : (
        blocks.map((block, blockIndex) => {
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
                      <Chevron expanded={!toggledNotices.has(i)} />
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
                <Chevron expanded={isExpanded} />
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
