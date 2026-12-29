import { ASSISTANT_MODE_LABELS, deleteAllSidebarSessions, deleteSidebarSession, openSidebarSession, useSessionsStore } from "../../stores/sessionsStore";

function formatSessionDate(timestamp: number): string {
  const date = new Date(timestamp);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** Session history: the current mode's conversations, newest first. */
export default function SessionList({ sessions }: { sessions: SessionSummary[] }) {
  const assistantMode = useSessionsStore((s) => s.assistantMode);
  const currentSessionId = useSessionsStore((s) => s.currentSessionId);
  const pendingApprovals = useSessionsStore((s) => s.pendingApprovals);
  const runningAgents = useSessionsStore((s) => s.runningAgents);

  return (
    <div className="assistant-session-history">
      {sessions.length > 0 && (
        <button
          type="button"
          className="assistant-session-delete-all"
          onClick={() => { if (window.confirm("Delete all conversations? This can't be undone.")) deleteAllSidebarSessions(); }}
        >
          Delete all chats
        </button>
      )}
      {sessions.filter(s => s.mode === assistantMode).length === 0 ? (
        <div className="assistant-session-empty">No {ASSISTANT_MODE_LABELS[assistantMode].toLowerCase()} sessions yet.</div>
      ) : (
        sessions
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
  );
}
