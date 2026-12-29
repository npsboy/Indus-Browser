import { useEffect, useLayoutEffect, useRef, useState } from "react";
import ContextMenu from "./ContextMenu";
import { useUiBlur } from "../lib/overlayDocs";
import { navigateTabToUrl } from "../lib/tabActions";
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

const TRANSLATE_POPUP_TOP = 92;
const closeTranslate = () => useChromeStore.setState({ translatePopup: null });

function TranslatePopupBody({ popup }: { popup: NonNullable<ReturnType<typeof useChromeStore.getState>["translatePopup"]> }) {
  const [result, setResult] = useState<{ ok: boolean; text?: string; from?: string } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useUiBlur(true, closeTranslate);

  useEffect(() => {
    let cancelled = false;
    window.api?.translateText(popup.text, popup.target).then((r) => !cancelled && setResult(r));
    return () => { cancelled = true; };
  }, [popup]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    // Top right, just under the toolbar.
    el.style.left = `${Math.max(8, window.innerWidth - width - 16)}px`;
    el.style.top = `${TRANSLATE_POPUP_TOP}px`;
    el.style.visibility = "visible";
    el.focus({ preventScroll: true });
  }, [popup, result]);

  const fullPage = () => {
    closeTranslate();
    if (popup.pageUrl) navigateTabToUrl(popup.tabId, `https://translate.google.com/translate?sl=auto&tl=${popup.target}&u=${encodeURIComponent(popup.pageUrl)}`);
  };
  const langName = (code?: string) => {
    try { return code ? new Intl.DisplayNames([navigator.language], { type: "language" }).of(code) ?? code : "Detected"; } catch { return code ?? "Detected"; }
  };

  return (
    <>
      <div className="context-menu-overlay" onMouseDown={closeTranslate} onContextMenu={(e) => { e.preventDefault(); closeTranslate(); }} />
      <div ref={ref} className="translate-popup" tabIndex={-1} style={{ visibility: "hidden" }} onKeyDown={(e) => e.key === "Escape" && closeTranslate()}>
        <div className="translate-tabs">
          <span className="translate-tab">{langName(result?.from)}</span>
          <span className="translate-tab active">{langName(popup.target)}</span>
          <button className="translate-close" onClick={closeTranslate} aria-label="Close"><span className="material-symbols-outlined">close</span></button>
        </div>
        <div className="translate-body">
          {result === null ? "Translating…" : result.ok ? result.text : "Couldn't translate this text."}
        </div>
        <div className="translate-actions">
          <button className="translate-full" onClick={fullPage} disabled={!popup.pageUrl}>Translate full page</button>
        </div>
        <div className="translate-footer">Google Translate</div>
      </div>
    </>
  );
}

export function TranslatePopupHost() {
  const popup = useChromeStore((s) => s.translatePopup);
  if (!popup) return null;
  return (
    <OverlayPortal slot="context-menu" margin={0} autoFocus>
      <TranslatePopupBody key={`${popup.x},${popup.y},${popup.text}`} popup={popup} />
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
