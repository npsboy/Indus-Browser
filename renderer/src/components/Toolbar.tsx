import backIcon from "../assets/Icons/Back-Grey.png";
import forwardIcon from "../assets/Icons/Forward-Grey.png";
import refreshIcon from "../assets/Icons/Refresh-Grey.png";
import Omnibox from "./Omnibox";
import AppMenu from "./AppMenu";
import AgentButton from "./AgentSidebar/AgentButton";
import { NEW_TAB_URL, isInternalUrl } from "../lib/internalUrls";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { goBack, goForward, reloadActiveTab, stopActiveTab } from "../lib/tabActions";
import { useTabsStore } from "../stores/tabsStore";
import { useSettingsStore } from "../stores/settingsStore";
import { navigateActiveTabToUrl } from "../lib/tabActions";

/** Back / forward / reload, the address bar, and the right side (agent button or incognito badge, menu). */
export default function Toolbar() {
  const settings = useSettingsStore((s) => s.settings);
  const activeTab = useTabsStore((s) => s.tabsState.tabs.find((t) => t.isActive));
  const activeIsWeb = Boolean(activeTab && !isInternalUrl(activeTab.url));
  const canGoBack = Boolean(activeTab && activeTab.historyIndex > 0);
  const canGoForward = Boolean(activeTab && activeTab.historyIndex < activeTab.history.length - 1);

  return (
    <div className="toolbar">
      {/* Navigation Controls */}
      <div className="nav-controls">
        <button className="nav-button" onClick={goBack} disabled={!canGoBack} title="Back (Alt+Left)">
          <img src={backIcon} alt="Back" className="icon-adaptive" />
        </button>
        <button className="nav-button" onClick={goForward} disabled={!canGoForward} title="Forward (Alt+Right)">
          <img src={forwardIcon} alt="Forward" className="icon-adaptive" />
        </button>
        {activeTab?.isLoading && activeIsWeb ? (
          <button className="nav-button" onClick={stopActiveTab} title="Stop loading (Esc)">
            <svg className="nav-svg" width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M2.5 2.5l9 9M11.5 2.5l-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        ) : (
          <button
            className="nav-button reload-button"
            onClick={(e) => reloadActiveTab(e.shiftKey || e.ctrlKey)}
            disabled={!activeIsWeb}
            title="Reload (Ctrl+R)"
          >
            <img src={refreshIcon} alt="Reload" className="icon-adaptive" />
          </button>
        )}
        {settings?.showHomeButton && (
          <button className="nav-button" onClick={() => navigateActiveTabToUrl(settings.homePage || NEW_TAB_URL, true)} title="Home">
            <span className="material-symbols-outlined">home</span>
          </button>
        )}
      </div>

      <Omnibox />

      {/* Right Side Icons */}
      <div className="toolbar-right">
        {IS_INCOGNITO ? (
          <div className="incognito-badge" title="You’re browsing privately. Pages you view here won’t be saved to history, and cookies and site data are deleted when you close all incognito windows.">
            <span className="material-symbols-outlined">domino_mask</span>
            Incognito
          </div>
        ) : (
          <AgentButton />
        )}

        <AppMenu />
      </div>
    </div>
  );
}
