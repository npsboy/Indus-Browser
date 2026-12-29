import { useRef } from "react";
import { OverlayPortal } from "../lib/overlay";
import { useDismiss } from "../hooks/useDismiss";
import { BOOKMARKS_URL, CLEAR_DATA_URL, COOKIES_URL, DOWNLOADS_URL, HISTORY_URL, NEW_TAB_URL, SETTINGS_URL, isBookmarksUrl, isCookiesUrl, isDownloadsUrl, isHistoryUrl, isInternalUrl, isSettingsUrl } from "../lib/internalUrls";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { addTab, changeActiveZoom, openFindBar, openSingletonTab, reopenClosedTab, toggleDevToolsForTab } from "../lib/tabActions";
import { useChromeStore } from "../stores/chromeStore";
import { useDevToolsStore } from "../stores/devtoolsStore";
import { useTabsStore } from "../stores/tabsStore";

const closeAppMenu = () => useChromeStore.setState({ appMenuOpen: false });

/** The toolbar's ⋮ menu: new tab / window, zoom, History, site data, Settings, Find, DevTools. */
export default function AppMenu() {
  const appMenuOpen = useChromeStore((s) => s.appMenuOpen);
  const activeTab = useTabsStore((s) => s.tabsState.tabs.find((t) => t.isActive));
  const closedCount = useTabsStore((s) => s.tabsState.closedCount);
  const activeDevtoolsOpen = useDevToolsStore((s) => Boolean(activeTab && s.requests[activeTab.id]?.open));
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(appMenuOpen, ref, closeAppMenu);

  const activeIsWeb = Boolean(activeTab && !isInternalUrl(activeTab.url));
  const zoomPercent = Math.round((activeTab?.zoom ?? 1) * 100);

  return (
    <div className="app-menu-anchor" ref={ref}>
      <button
        type="button"
        className={`nav-button app-menu-button${appMenuOpen ? " open" : ""}`}
        title="Customize and control Indus"
        aria-label="Menu"
        onClick={() => useChromeStore.setState((s) => ({ appMenuOpen: !s.appMenuOpen }))}
      >
        <span className="material-symbols-outlined">more_vert</span>
      </button>
      {appMenuOpen && (
        <OverlayPortal slot="app-menu" margin={{ top: 8, right: 42, bottom: 58, left: 42 }}>
        <div className="popover app-menu" role="menu">
          {(
            [
              { label: "New tab", icon: "add", shortcut: "Ctrl+T", onSelect: () => addTab(NEW_TAB_URL) },
              { label: "New Incognito window", icon: "domino_mask", shortcut: "Ctrl+Shift+N", onSelect: () => window.api?.openIncognitoWindow() },
              { label: "Reopen closed tab", icon: "undo", shortcut: "Ctrl+Shift+T", disabled: closedCount === 0, onSelect: reopenClosedTab },
            ] as const
          ).map((item) => (
            <button key={item.label} type="button" className="app-menu-item" disabled={"disabled" in item && item.disabled} onClick={() => { closeAppMenu(); item.onSelect(); }}>
              <span className="material-symbols-outlined">{item.icon}</span>
              <span className="app-menu-label">{item.label}</span>
              <span className="app-menu-shortcut">{item.shortcut}</span>
            </button>
          ))}
          <div className="app-menu-separator" />
          <div className="app-menu-zoom">
            <span className="material-symbols-outlined">search</span>
            <span className="app-menu-label">Zoom</span>
            <div className="app-menu-zoom-controls">
              <button type="button" onClick={() => changeActiveZoom(-1)} disabled={!activeIsWeb || zoomPercent <= 25} title="Zoom out (Ctrl+−)">
                <span className="material-symbols-outlined">remove</span>
              </button>
              <button type="button" className="app-menu-zoom-value" onClick={() => changeActiveZoom(0)} disabled={!activeIsWeb} title="Reset (Ctrl+0)">
                {activeIsWeb ? `${zoomPercent}%` : "—"}
              </button>
              <button type="button" onClick={() => changeActiveZoom(1)} disabled={!activeIsWeb || zoomPercent >= 500} title="Zoom in (Ctrl+=)">
                <span className="material-symbols-outlined">add</span>
              </button>
            </div>
          </div>
          <div className="app-menu-separator" />
          {(
            [
              ...(IS_INCOGNITO ? [] : [{ label: "History", icon: "history", shortcut: "Ctrl+H", onSelect: () => openSingletonTab(HISTORY_URL, isHistoryUrl) }]),
              ...(IS_INCOGNITO ? [] : [
                { label: "Bookmarks", icon: "star", shortcut: "Ctrl+Shift+O", onSelect: () => openSingletonTab(BOOKMARKS_URL, isBookmarksUrl) },
                { label: "Downloads", icon: "download", shortcut: "Ctrl+J", onSelect: () => openSingletonTab(DOWNLOADS_URL, isDownloadsUrl) },
              ]),
              { label: "Clear browsing data", icon: "delete_sweep", shortcut: "Ctrl+Shift+Del", onSelect: () => openSingletonTab(CLEAR_DATA_URL, isSettingsUrl) },
              { label: "Cookies and site data", icon: "cookie", shortcut: "", onSelect: () => openSingletonTab(COOKIES_URL, isCookiesUrl) },
              { label: "Settings & Shields", icon: "settings", shortcut: "", onSelect: () => openSingletonTab(SETTINGS_URL, isSettingsUrl) },
              { label: "Print…", icon: "print", shortcut: "Ctrl+P", disabled: !activeIsWeb, onSelect: () => activeTab && window.api?.tabs.pageCommand(activeTab.id, "print") },
              { label: "Save page as…", icon: "save", shortcut: "Ctrl+S", disabled: !activeIsWeb, onSelect: () => activeTab && window.api?.tabs.pageCommand(activeTab.id, "savePage") },
              { label: "Full screen", icon: "fullscreen", shortcut: "F11", onSelect: () => window.api?.toggleFullscreen() },
              { label: "Find…", icon: "find_in_page", shortcut: "Ctrl+F", disabled: !activeIsWeb, onSelect: openFindBar },
              { label: activeDevtoolsOpen ? "Close developer tools" : "Developer tools", icon: "code", shortcut: "F12", disabled: !activeIsWeb, onSelect: () => activeTab && toggleDevToolsForTab(activeTab.id) },
            ] as const
          ).map((item) => (
            <button key={item.label} type="button" className="app-menu-item" disabled={"disabled" in item && item.disabled} onClick={() => { closeAppMenu(); item.onSelect(); }}>
              <span className="material-symbols-outlined">{item.icon}</span>
              <span className="app-menu-label">{item.label}</span>
              <span className="app-menu-shortcut">{item.shortcut}</span>
            </button>
          ))}
        </div>
        </OverlayPortal>
      )}
    </div>
  );
}
