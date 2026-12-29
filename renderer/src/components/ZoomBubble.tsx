import { useEffect, useRef } from "react";
import { OverlayPortal } from "../lib/overlay";
import { useDismiss } from "../hooks/useDismiss";
import { isInternalUrl } from "../lib/internalUrls";
import { changeActiveZoom } from "../lib/tabActions";
import { showZoomBubble, useChromeStore } from "../stores/chromeStore";
import { useTabsStore } from "../stores/tabsStore";

const hideZoomBubble = () => useChromeStore.setState({ zoomBubble: null });

/**
 * The address bar's zoom chip (when the page isn't at 100%) and the zoom bubble under it.
 * Chip and bubble share one dismiss boundary so the chip can toggle the bubble.
 */
export default function ZoomBubble({ addressFocused }: { addressFocused: boolean }) {
  const zoomBubble = useChromeStore((s) => s.zoomBubble);
  const activeTab = useTabsStore((s) => s.tabsState.tabs.find((t) => t.isActive));
  const ref = useRef<HTMLDivElement>(null);
  const hoverRef = useRef(false);
  useDismiss(Boolean(zoomBubble?.pinned), ref, hideZoomBubble);

  // Not pinned: it hides itself a moment after the last change (not while hovered).
  useEffect(() => {
    if (!zoomBubble || zoomBubble.pinned) return;
    const id = window.setTimeout(() => {
      if (!hoverRef.current) hideZoomBubble();
    }, 1800);
    return () => window.clearTimeout(id);
  }, [zoomBubble]);

  const activeIsWeb = Boolean(activeTab && !isInternalUrl(activeTab.url));
  const zoomPercent = Math.round((activeTab?.zoom ?? 1) * 100);

  return (
    <div className="zoom-anchor" ref={ref}>
    {activeIsWeb && zoomPercent !== 100 && !addressFocused && (
      <button
        type="button"
        className="address-chip-button"
        title={`Zoom: ${zoomPercent}%`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => (zoomBubble?.pinned ? hideZoomBubble() : showZoomBubble(true))}
      >
        <span className="material-symbols-outlined">{zoomPercent > 100 ? "zoom_in" : "zoom_out"}</span>
      </button>
    )}

    {zoomBubble && activeIsWeb && (
      <OverlayPortal slot="zoom-bubble" margin={{ top: 8, right: 42, bottom: 58, left: 42 }}>
      <div
        className="popover zoom-bubble"
        key={zoomBubble.pinned ? "pinned" : "auto"}
        onMouseEnter={() => (hoverRef.current = true)}
        onMouseLeave={() => {
          hoverRef.current = false;
          useChromeStore.setState((s) => (s.zoomBubble ? { zoomBubble: { ...s.zoomBubble, seq: s.zoomBubble.seq + 1 } } : s));
        }}
      >
        <span className="zoom-bubble-value" key={zoomPercent}>{zoomPercent}%</span>
        <button type="button" className="zoom-bubble-btn" onClick={() => changeActiveZoom(-1)} title="Zoom out (Ctrl+−)" disabled={zoomPercent <= 25}>
          <span className="material-symbols-outlined">remove</span>
        </button>
        <button type="button" className="zoom-bubble-btn" onClick={() => changeActiveZoom(1)} title="Zoom in (Ctrl+=)" disabled={zoomPercent >= 500}>
          <span className="material-symbols-outlined">add</span>
        </button>
        <button type="button" className="zoom-bubble-reset" onClick={() => changeActiveZoom(0)} disabled={zoomPercent === 100}>
          Reset
        </button>
      </div>
      </OverlayPortal>
    )}
    </div>
  );
}
