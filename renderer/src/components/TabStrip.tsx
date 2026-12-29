import { useEffect, type MouseEvent as ReactMouseEvent } from "react";
import logo from "../assets/logos/Logo-Orange.png";
import TabFavicon from "./TabFavicon";
import WindowControls from "./WindowControls";
import { NEW_TAB_URL, isInternalUrl, tabDisplayTitle } from "../lib/internalUrls";
import { formatDisplayUrl } from "../lib/url";
import { PLATFORM } from "../lib/windowConfig";
import { activateTab, addTab, closeTab, toggleTabMuted } from "../lib/tabActions";
import { openTabContextMenu } from "../lib/contextMenus";
import { TAB_GAP, getLiveTabs, isClosing, showTabOrder, useTabsStore, type Tab } from "../stores/tabsStore";

/** Room the strip keeps for padding, the new tab button and the window controls. */
const RESERVED_WIDTH = 20 + 32 + (PLATFORM === "darwin" ? 80 : PLATFORM === "win32" ? 150 : 0) + 20;

/** The tab bar: tabs (click, middle-click, drag to reorder, right-click), new tab, window controls. */
export default function TabStrip() {
  const tabs = useTabsStore((s) => s.tabsState.tabs);
  const closingIds = useTabsStore((s) => s.closingIds);
  const enteringIds = useTabsStore((s) => s.enteringIds);
  const tabWidth = useTabsStore((s) => s.tabWidth);
  const frozenTabWidth = useTabsStore((s) => s.frozenTabWidth);
  const draggingTab = useTabsStore((s) => s.dragging);
  const effectiveTabWidth = frozenTabWidth ?? tabWidth;
  const liveTabCount = tabs.length - closingIds.size;

  useEffect(() => {
    const calculateTabWidth = () => {
      const totalGaps = Math.max(0, liveTabCount - 1) * TAB_GAP;
      const availableWidth = window.innerWidth - RESERVED_WIDTH - totalGaps;
      if (liveTabCount > 0) {
        const widthPerTab = availableWidth / liveTabCount;
        // Clamp: Max 240px, Min 24px (enough to always keep the favicon visible)
        useTabsStore.setState({ tabWidth: Math.min(240, Math.max(24, widthPerTab)) });
      }
    };

    calculateTabWidth();
    window.addEventListener("resize", calculateTabWidth);
    return () => window.removeEventListener("resize", calculateTabWidth);
  }, [liveTabCount]);

  // ---- Drag to reorder
  function handleTabMouseDown(e: ReactMouseEvent, tab: Tab) {
    if (e.button === 1) {
      e.preventDefault(); // no autoscroll cursor; closing happens on auxclick
      return;
    }
    if (e.button !== 0 || isClosing(tab.id)) return;
    // Chrome activates on press, not release.
    activateTab(tab.id);

    const slot = effectiveTabWidth + TAB_GAP;
    const drag = { id: tab.id, startX: e.clientX, started: false, order: getLiveTabs().map((t) => t.id) };

    const onMove = (ev: MouseEvent) => {
      let dx = ev.clientX - drag.startX;
      if (!drag.started) {
        if (Math.abs(dx) < 5) return;
        drag.started = true;
      }
      const from = drag.order.indexOf(drag.id);
      const steps = Math.trunc(dx / slot + (dx > 0 ? 0.5 : -0.5));
      const to = Math.max(0, Math.min(drag.order.length - 1, from + steps));
      if (to !== from) {
        const order = [...drag.order];
        order.splice(from, 1);
        order.splice(to, 0, drag.id);
        drag.order = order;
        drag.startX += (to - from) * slot;
        dx = ev.clientX - drag.startX;
        // Shown at once (the dragged tab's offset was just rebased on it); main's copy follows.
        showTabOrder(order);
        window.api?.tabs.reorder(order);
      }
      // Don't let the dragged tab leave the strip.
      const index = drag.order.indexOf(drag.id);
      const minDx = -index * slot - 6;
      const maxDx = (drag.order.length - 1 - index) * slot + 6;
      useTabsStore.setState({ dragging: { id: drag.id, dx: Math.max(minDx, Math.min(maxDx, dx)) } });
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      useTabsStore.setState({ dragging: null });
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  return (
    <div
      className={`tab-bar${draggingTab ? " dragging-tabs" : ""}`}
      onMouseLeave={() => useTabsStore.setState({ frozenTabWidth: null })}
    >
      {tabs.map((tab) => {
        const closing = closingIds.has(tab.id);
        const title = tabDisplayTitle(tab);
        const isDragging = draggingTab?.id === tab.id;
        const narrow = effectiveTabWidth < 64;
        return (
          <div
            key={tab.id}
            onMouseDown={(e) => handleTabMouseDown(e, tab)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(tab.id, { viaMouse: true });
              }
            }}
            onContextMenu={(e) => openTabContextMenu(e, tab)}
            className={[
              "tab",
              tab.isActive && "active",
              closing && "closing",
              isDragging && "dragging",
              narrow && "narrow",
              enteringIds.has(tab.id) && "entering",
            ].filter(Boolean).join(" ")}
            style={{
              width: `${effectiveTabWidth}px`,
              transform: isDragging ? `translateX(${draggingTab.dx}px)` : undefined,
            }}
            title={isInternalUrl(tab.url) ? title : `${title}\n${formatDisplayUrl(tab.url)}`}
          >
            {tab.isLoading && !isInternalUrl(tab.url) ? (
              <span className="tab-spinner" aria-label="Loading" />
            ) : isInternalUrl(tab.url) ? (
              <img src={logo} alt="" className="tab-favicon" />
            ) : (
              <TabFavicon key={tab.faviconUrl ?? "none"} src={tab.faviconUrl} />
            )}
            <span className="tab-title">{title}</span>
            {(tab.audible || tab.muted) && !narrow && (
              <button
                type="button"
                className={`tab-audio${tab.muted ? " muted" : ""}`}
                title={tab.muted ? "Unmute tab" : "Mute tab"}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleTabMuted(tab.id);
                }}
              >
                <span className="material-symbols-outlined">{tab.muted ? "volume_off" : "volume_up"}</span>
              </button>
            )}
            <button
              type="button"
              className="tab-close"
              title="Close tab (Ctrl+W)"
              aria-label="Close tab"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                closeTab(tab.id, { viaMouse: true });
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                <path d="M9,1L1,9M1,1l8,8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        );
      })}
      <button
        onClick={() => addTab(NEW_TAB_URL)}
        className="new-tab-button"
        title="New tab (Ctrl+T)"
        aria-label="New tab"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <path d="M7 1.5v11M1.5 7h11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>

      {/* Window Controls - Windows (right side) */}
      {PLATFORM === "win32" && <WindowControls />}
    </div>
  );
}
