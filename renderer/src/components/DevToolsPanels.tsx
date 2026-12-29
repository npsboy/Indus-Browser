import { useEffect } from "react";
import DevToolsPanel from "./DevToolsPanel";
import { isInternalUrl } from "../lib/internalUrls";
import { closeDevToolsForTab } from "../lib/tabActions";
import { setDevToolsWidth, useDevToolsStore } from "../stores/devtoolsStore";
import { useChromeStore } from "../stores/chromeStore";
import { useTabsStore } from "../stores/tabsStore";
import { useSessionsStore } from "../stores/sessionsStore";

let resizeStart: { startX: number; startWidth: number } | null = null;

/** Each tab's docked DevTools panel (shown for the active tab), right of the page. */
export default function DevToolsPanels() {
  // Not memoized: a panel re-reports where its view goes after every render, and the
  // sidebar opening or being resized moves it without resizing it, so it has to re-render
  // then (as it did inside App).
  "use no memo";
  const tabs = useTabsStore((s) => s.tabsState.tabs);
  const devtools = useDevToolsStore((s) => s.requests);
  const devtoolsWidth = useDevToolsStore((s) => s.width);
  const isResizing = useDevToolsStore((s) => s.isResizing);
  useSessionsStore((s) => s.showAssistant);
  useChromeStore((s) => s.sidebarWidth);

  useEffect(() => {
    if (!isResizing) return;
    const onMove = (e: MouseEvent) => {
      const drag = resizeStart;
      if (!drag) return;
      const max = Math.max(320, window.innerWidth - 360);
      setDevToolsWidth(Math.min(max, Math.max(280, drag.startWidth + (drag.startX - e.clientX))));
    };
    const onUp = () => useDevToolsStore.setState({ isResizing: false });
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };
  }, [isResizing]);

  return (
    <>
      {tabs.map((tab) =>
        devtools[tab.id] && !isInternalUrl(tab.url) ? (
          <DevToolsPanel
            key={`devtools-${tab.id}`}
            request={devtools[tab.id]}
            visible={tab.isActive && devtools[tab.id].open}
            width={devtoolsWidth}
            tabId={tab.id}
            onClose={() => closeDevToolsForTab(tab.id)}
            onResizeStart={(clientX) => {
              resizeStart = { startX: clientX, startWidth: devtoolsWidth };
              useDevToolsStore.setState({ isResizing: true });
            }}
          />
        ) : null
      )}
    </>
  );
}
