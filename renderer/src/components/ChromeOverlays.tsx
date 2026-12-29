import { useEffect } from "react";
import ContextMenu from "./ContextMenu";
import { OverlayPortal } from "../lib/overlay";
import { useChromeStore } from "../stores/chromeStore";
import { useDevToolsStore } from "../stores/devtoolsStore";
import { useTabsStore } from "../stores/tabsStore";

const closeContextMenu = () => useChromeStore.setState({ contextMenu: null });

/** The open right-click menu. Its backdrop covers the window, so the overlay does too: a click anywhere closes it. */
export function ContextMenuHost() {
  const contextMenu = useChromeStore((s) => s.contextMenu);
  if (!contextMenu) return null;
  return (
    <OverlayPortal slot="context-menu" margin={0} autoFocus>
      <ContextMenu key={`${contextMenu.x},${contextMenu.y}`} menu={contextMenu} onClose={closeContextMenu} />
    </OverlayPortal>
  );
}

/** Captures mouse events while the sidebar / DevTools is resized or a tab dragged. */
export function InteractionShield() {
  const isResizingSidebar = useChromeStore((s) => s.isResizingSidebar);
  const isResizingDevtools = useDevToolsStore((s) => s.isResizing);
  const draggingTab = useTabsStore((s) => s.dragging);
  if (!isResizingSidebar && !isResizingDevtools && !draggingTab) return null;
  return (
    // Over the pages too (an overlay), so a drag across a page keeps reaching the UI.
    <OverlayPortal slot="shield" margin={0} forwardMouse>
      <div
        className="interaction-shield"
        style={{ cursor: draggingTab ? "default" : "col-resize" }}
      />
    </OverlayPortal>
  );
}

/** "Show mouse coordinates" (page context menu): page coordinates over the page, window ones over the UI. */
export function MouseCoords() {
  const showMouseCoords = useChromeStore((s) => s.showMouseCoords);
  const mousePos = useChromeStore((s) => s.mousePos);

  useEffect(() => {
    if (!showMouseCoords) return;
    // Over the page, main reports page coordinates (tabs:event "mouse"); over the UI, window ones.
    window.api?.tabs.trackMouse(true);
    const handleMouseMove = (e: MouseEvent) => useChromeStore.setState({ mousePos: { x: Math.round(e.clientX), y: Math.round(e.clientY) } });
    window.addEventListener("mousemove", handleMouseMove);
    return () => {
      window.api?.tabs.trackMouse(false);
      window.removeEventListener("mousemove", handleMouseMove);
    };
  }, [showMouseCoords]);

  if (!showMouseCoords) return null;
  return (
    <div
      className="mouse-coords-overlay"
      onClick={() => useChromeStore.setState({ showMouseCoords: false })}
      title="Click to close"
    >
      X: {mousePos.x} &nbsp; Y: {mousePos.y}
    </div>
  );
}
