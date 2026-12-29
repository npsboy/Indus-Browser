import logo from "../../assets/logos/Logo-Orange.png";
import { useSessionsStore } from "../../stores/sessionsStore";

/** The toolbar's Agent button: opens / closes the sidebar; a badge when an agent is waiting for you. */
export default function AgentButton() {
  const showAssistant = useSessionsStore((s) => s.showAssistant);
  const anyApprovalPending = useSessionsStore((s) => Object.values(s.pendingApprovals).some((list) => list.length > 0));
  return (
    <button
      className={`icon-button agent-button ${showAssistant ? "active" : ""}`}
      title={anyApprovalPending ? "Agent: waiting for you" : "Agent"}
      onClick={() => useSessionsStore.setState({ showAssistant: !showAssistant })}
    >
      <img src={logo} alt="" className="assistant-icon" />Agent
      {anyApprovalPending && !showAssistant && <span className="agent-button-badge" aria-label="Waiting for you" />}
    </button>
  );
}
