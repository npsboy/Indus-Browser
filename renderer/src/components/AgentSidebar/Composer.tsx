import { useRef, type Dispatch, type SetStateAction } from "react";
import stopIcon from "../../assets/Icons/Stop-white.png";
import pauseIcon from "../../assets/Icons/Pause-White.png";
import playIcon from "../../assets/Icons/Play-White.png";
import type { useImageAttachment } from "../../hooks/useImageAttachment";
import { APPROVAL_MODE_ALWAYS_ON, APPROVAL_MODE_INFO, APPROVAL_MODE_ORDER } from "../../lib/approvalMode";
import { IS_INCOGNITO } from "../../lib/windowConfig";
import { useSettingsStore } from "../../stores/settingsStore";
import {
  ASSISTANT_MODE_LABELS, activeTabForChat, pauseAgent, resumeAgent, resumeLastRun, setAgentRunState, stopAgent, useSessionsStore, type StepDelay,
} from "../../stores/sessionsStore";

const NO_APPROVALS: AgentApprovalRequest[] = [];
const NO_DELAY: StepDelay | undefined = undefined;

type ComposerProps = {
  imageAttachment: ReturnType<typeof useImageAttachment>;
  showAssistantMenu: boolean;
  setShowAssistantMenu: Dispatch<SetStateAction<boolean>>;
  showApprovalMenu: boolean;
  setShowApprovalMenu: Dispatch<SetStateAction<boolean>>;
};

/** The sidebar's bottom: Resume / Pause / step wait, the message box, attachments, mode and Approval mode pickers. */
export default function Composer({ imageAttachment, showAssistantMenu, setShowAssistantMenu, showApprovalMenu, setShowApprovalMenu }: ComposerProps) {
  const chatInput = useSessionsStore((s) => s.chatInput);
  const assistantMode = useSessionsStore((s) => s.assistantMode);
  const currentSummary = useSessionsStore((s) => s.summaries[s.currentSessionId]);
  const isAgentRunning = useSessionsStore((s) => !!s.runningAgents[s.currentSessionId]);
  const isAgentPaused = useSessionsStore((s) => !!s.runningAgents[s.currentSessionId]?.paused);
  const currentApprovals = useSessionsStore((s) => s.pendingApprovals[s.currentSessionId] ?? NO_APPROVALS);
  const currentStepDelay = useSessionsStore((s) => (s.runningAgents[s.currentSessionId] ? s.stepDelays[s.currentSessionId] : NO_DELAY));
  const stepDelayNow = useSessionsStore((s) => s.stepDelayNow);
  const approvalOverride = useSettingsStore((s) => s.approvalOverride);
  const settings = useSettingsStore((s) => s.settings);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const isChatLoading = !!currentSummary?.chatBusy;
  const isAgentWaiting = currentApprovals.length > 0;
  // Sub-second waits (like the default) would just flash "1s" every step, so they get no countdown.
  const stepWaitLeft = currentStepDelay?.waitUntil && currentStepDelay.ms >= 1000 && !isAgentPaused
    ? Math.ceil((currentStepDelay.waitUntil - stepDelayNow) / 1000)
    : 0;
  const setChatInput = (chatInput: string) => useSessionsStore.setState({ chatInput });

  const handleInputResize = () => {
    if (textareaRef.current) {
      const MAX_HEIGHT = 200;
      textareaRef.current.style.height = 'auto';
      const newHeight = Math.min(textareaRef.current.scrollHeight, MAX_HEIGHT);
      textareaRef.current.style.height = `${newHeight}px`;
      textareaRef.current.style.overflowY = textareaRef.current.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
    }
  };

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

    const sessionId = useSessionsStore.getState().currentSessionId;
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
      if (sessionId === useSessionsStore.getState().currentSessionId) useSessionsStore.setState(s => ({ chatInput: s.chatInput || text }));
      return;
    }
  }

  const approvalMode = approvalOverride ?? settings?.approvalMode ?? 'balanced';

  return (
    <div className="assistant-input-container">
      {!isAgentRunning && currentSummary?.resumable && (
        <div className="agent-control-row">
          <button
            type="button"
            className="agent-resume-button"
            onClick={resumeLastRun}
            title="Continue the last run where it stopped"
          >
            <img src={playIcon} alt="" className="icon-adaptive" />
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
            onClick={isAgentPaused ? resumeAgent : pauseAgent}
            title={isAgentPaused ? "Resume" : "Pause"}
          >
            <img src={isAgentPaused ? playIcon : pauseIcon} alt={isAgentPaused ? "Resume" : "Pause"} className="icon-adaptive" />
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
          <button className="agent-stop-button" onClick={stopAgent} title="Stop">
            <img src={stopIcon} alt="Stop" className="icon-adaptive" />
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
                  onClick={() => { useSessionsStore.setState({ assistantMode: mode }); setShowAssistantMenu(false); }}
                >
                  {ASSISTANT_MODE_LABELS[mode]}
                </div>
              ))}
            </div>
          )}
        </div>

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
      </div>
    </div>
  );
}
