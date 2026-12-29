import cursorIcon from "../../assets/Icons/cursor-white.png";
import { OverlayPortal } from "../../lib/overlay";
import { getAgentTabs, useTabsStore } from "../../stores/tabsStore";
import { useSessionsStore } from "../../stores/sessionsStore";

/** Flashes where the agent clicked, over the tab you're looking at. */
export default function AgentCursor() {
  const agentCursor = useSessionsStore((s) => s.agentCursor);
  // Only while that agent is running and you're on its tab (the cursor of a finished run, or of another tab, is not drawn).
  const live = useSessionsStore((s) => !!agentCursor && !!s.runningAgents[agentCursor.sessionId]);
  const onAgentTab = useTabsStore((s) => !!agentCursor && s.tabsState.tabs.some((t) => t.isActive && getAgentTabs()[agentCursor.sessionId] === t.id));
  if (!agentCursor || !live || !onAgentTab) return null;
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
