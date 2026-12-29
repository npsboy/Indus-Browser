import "./App.css";
import { useEffect, useState } from "react";
import { IS_INCOGNITO } from "./lib/windowConfig";
import { useSettingsStore } from "./stores/settingsStore";
import "./stores/localDataStore";
import BookmarksBar from "./components/BookmarksBar";
// Subscribes once to what main tells this window about its pages and shortcuts.
import "./lib/mainEvents";
import TabStrip from "./components/TabStrip";
import Toolbar from "./components/Toolbar";
import PageArea from "./components/PageArea";
import DevToolsPanels from "./components/DevToolsPanels";
import { ContextMenuHost, InteractionShield, MouseCoords, TranslatePopupHost } from "./components/ChromeOverlays";
import AgentCursor from "./components/AgentSidebar/AgentCursor";
import AgentSidebar from "./components/AgentSidebar/AgentSidebar";

/**
 * The browser window's layout. State lives in the stores (src/stores; main owns tabs,
 * conversations and history), and each part subscribes to what it draws.
 */
/** Whether the window is drawn light: the Theme setting, or the OS when it's "System". Incognito is always dark. */
function useLightTheme(): boolean {
  const theme = useSettingsStore((s) => s.settings?.theme ?? "dark");
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return !IS_INCOGNITO && (theme === "light" || (theme === "system" && !systemDark));
}

function App() {
  const light = useLightTheme();
  return (
    <div className={`app-container dark${light ? " light" : ""}${IS_INCOGNITO ? " incognito" : ""}`}>
      {/* Agent click cursor flash */}
      <AgentCursor />
      <MouseCoords />
      {/* Captures mouse events during resizing / tab dragging */}
      <InteractionShield />
      <ContextMenuHost />
      <TranslatePopupHost />

      <TabStrip />
      <Toolbar />
      <BookmarksBar />

      <div className="webview-container">
        <PageArea />
        <DevToolsPanels />
        <AgentSidebar />
      </div>
    </div>
  );
}

export default App;
