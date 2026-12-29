import "./App.css";
import { IS_INCOGNITO } from "./lib/windowConfig";
// Subscribes once to what main tells this window about its pages and shortcuts.
import "./lib/mainEvents";
import TabStrip from "./components/TabStrip";
import Toolbar from "./components/Toolbar";
import PageArea from "./components/PageArea";
import DevToolsPanels from "./components/DevToolsPanels";
import { ContextMenuHost, InteractionShield, MouseCoords } from "./components/ChromeOverlays";
import AgentCursor from "./components/AgentSidebar/AgentCursor";
import AgentSidebar from "./components/AgentSidebar/AgentSidebar";

/**
 * The browser window's layout. State lives in the stores (src/stores; main owns tabs,
 * conversations and history), and each part subscribes to what it draws.
 */
function App() {
  return (
    <div className={`app-container dark${IS_INCOGNITO ? " incognito" : ""}`}>
      {/* Agent click cursor flash */}
      <AgentCursor />
      <MouseCoords />
      {/* Captures mouse events during resizing / tab dragging */}
      <InteractionShield />
      <ContextMenuHost />

      <TabStrip />
      <Toolbar />

      <div className="webview-container">
        <PageArea />
        <DevToolsPanels />
        <AgentSidebar />
      </div>
    </div>
  );
}

export default App;
