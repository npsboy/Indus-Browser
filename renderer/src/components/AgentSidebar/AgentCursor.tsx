import cursorIcon from "../../assets/Icons/cursor-white.png";
import { OverlayPortal } from "../../lib/overlay";
import { useSessionsStore } from "../../stores/sessionsStore";

/** Flashes where the agent clicked, over the tab you're looking at. */
export default function AgentCursor() {
  const agentCursor = useSessionsStore((s) => s.agentCursor);
  if (!agentCursor) return null;
  return (
    <OverlayPortal slot="agent-cursor" margin={0}>
      <img
        src={cursorIcon}
        className="agent-cursor-indicator"
        style={{ left: agentCursor.x, top: agentCursor.y }}
      />
    </OverlayPortal>
  );
}
