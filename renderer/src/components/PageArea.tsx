import { useEffect, useLayoutEffect, useRef } from "react";
import NewTabPage from "../pages/NewTabPage";
import ChatPage from "../pages/ChatPage";
import HistoryPage from "../pages/HistoryPage";
import CookiesPage from "../pages/CookiesPage";
import SettingsPage from "../pages/SettingsPage";
import DownloadsPage from "../pages/DownloadsPage";
import BookmarksPage from "../pages/BookmarksPage";
import FindBar from "./FindBar";
import DownloadToasts from "./DownloadToasts";
import { OverlayPortal } from "../lib/overlay";
import { CHAT_URL, NEW_TAB_URL, isBookmarksUrl, isChatUrl, isCookiesUrl, isDownloadsUrl, isHistoryUrl, isInternalUrl, isNewTabUrl, isSettingsUrl } from "../lib/internalUrls";
import { hostnameOf } from "../lib/url";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { handleNewTabSearch } from "../lib/newTabSearch";
import { addTab, closeTab, reloadActiveTab, setTabTitle, updateTabUrl } from "../lib/tabActions";
import { useChromeStore } from "../stores/chromeStore";
import { useHistoryStore } from "../stores/historyStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useTabsStore } from "../stores/tabsStore";

function friendlyLoadError(code: number, host: string) {
  if (code === -105 || code === -137) return `${host || "This site"}’s server IP address could not be found.`;
  if (code === -106) return "You’re not connected to the internet.";
  if (code === -102) return `${host || "The site"} refused to connect.`;
  if (code === -118 || code === -7) return `${host || "The site"} took too long to respond.`;
  if (code === -101 || code === -100) return "The connection was reset.";
  if (code <= -200 && code > -300) return "Your connection to this site is not private.";
  return "The page couldn’t be loaded.";
}

/** Chrome's link-hover status bubble. Mounted only while shown: an overlay takes clicks even where it's transparent. */
function StatusBubble({ activeIsWeb }: { activeIsWeb: boolean }) {
  const hoverUrl = useChromeStore((s) => s.hoverUrl);
  if (!hoverUrl || !activeIsWeb) return null;
  return (
    <OverlayPortal slot="status" margin={0}>
      <div className="status-bubble visible" aria-hidden="true">
        {hoverUrl}
      </div>
    </OverlayPortal>
  );
}

/**
 * Where the pages go. Web pages are views main lays over this area; Indus's own pages are
 * drawn here (main hides the page views while one is active). Also the page's error page,
 * find bar, link-hover bubble and download toasts.
 */
export default function PageArea() {
  // Not memoized: the pages re-render whenever this does, as they did inside App (the new
  // tab page reads the search engine while rendering).
  "use no memo";
  const tabs = useTabsStore((s) => s.tabsState.tabs);
  const history = useHistoryStore((s) => s.entries);
  const settings = useSettingsStore((s) => s.settings);
  const newTabLeaving = useChromeStore((s) => s.newTabLeaving);
  const newTabRoutingError = useChromeStore((s) => s.newTabRoutingError);
  const activeTab = tabs.find((t) => t.isActive);
  const activeIsWeb = Boolean(activeTab && !isInternalUrl(activeTab.url));

  // Main lays the page views over .page-area: keep it told where that is. Checked after
  // every render as well, since the area can move without resizing.
  const pageAreaRef = useRef<HTMLDivElement | null>(null);
  const pageAreaSentRef = useRef("");
  const reportPageArea = () => {
    const el = pageAreaRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
    if (key === pageAreaSentRef.current) return;
    pageAreaSentRef.current = key;
    window.api?.tabs.setPageArea(rect);
  };
  const reportPageAreaRef = useRef(reportPageArea);
  useLayoutEffect(() => {
    reportPageAreaRef.current = reportPageArea;
    reportPageArea();
  });
  useEffect(() => {
    const el = pageAreaRef.current;
    if (!el) return;
    const onChange = () => reportPageAreaRef.current();
    const observer = new ResizeObserver(onChange);
    observer.observe(el);
    window.addEventListener("resize", onChange);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onChange);
    };
  }, []);

  return (
    <div className="page-area" ref={pageAreaRef}>
    {/* Fixed order (by id), so dragging tabs never remounts an internal page. */}
    {[...tabs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((tab) => {
      if (isNewTabUrl(tab.url)) {
        return (
          <div
            key={tab.id}
            data-tab-id={tab.id}
            className={`new-tab-shell${newTabLeaving && tab.isActive ? " leaving" : ""}`}
            style={{ display: tab.isActive ? "flex" : "none" }}
          >
            <NewTabPage
              displayName={settings?.profile.name || ""}
              incognito={IS_INCOGNITO}
              onSearch={handleNewTabSearch}
              routingError={newTabRoutingError}
              onOpenChat={IS_INCOGNITO ? undefined : () => updateTabUrl(tab.id, CHAT_URL)}
            />
          </div>
        );
      } else if (isChatUrl(tab.url)) {
        return (
          <div
            key={tab.id}
            className="chat-page-shell"
            style={{ display: tab.isActive ? "flex" : "none", flex: 1, width: "100%", height: "100%" }}
          >
            <ChatPage
              tabId={tab.id}
              initialUrl={tab.url}
              onUrlChange={(newUrl) => updateTabUrl(tab.id, newUrl)}
              onTitleChange={(title) => setTabTitle(tab.id, title)}
              onExitToNewTab={() => updateTabUrl(tab.id, NEW_TAB_URL)}
            />
          </div>
        );
      } else if (isHistoryUrl(tab.url)) {
        return (
          <div
            key={tab.id}
            className="history-page-shell"
            style={{ display: tab.isActive ? "flex" : "none", flex: 1, width: "100%", height: "100%" }}
          >
            <HistoryPage
              entries={history}
              onOpenUrl={(url) => addTab(url, { openerId: tab.id })}
              onClear={() => window.api?.history.clear()}
              onClose={() => closeTab(tab.id)}
            />
          </div>
        );
      } else if (isCookiesUrl(tab.url)) {
        let initialSite: string | undefined;
        try {
          initialSite = new URL(tab.url).searchParams.get("site") ?? undefined;
        } catch {
          initialSite = undefined;
        }
        return (
          <div
            key={tab.id}
            className="cookies-page-shell"
            style={{ display: tab.isActive ? "flex" : "none", flex: 1, width: "100%", height: "100%" }}
          >
            <CookiesPage key={tab.url} initialSite={initialSite} onClose={() => closeTab(tab.id)} />
          </div>
        );
      } else if (isSettingsUrl(tab.url)) {
        return (
          <div
            key={tab.id}
            className="cookies-page-shell"
            style={{ display: tab.isActive ? "flex" : "none", flex: 1, width: "100%", height: "100%" }}
          >
            <SettingsPage settings={settings} section={tab.url.split("#")[1]} onClose={() => closeTab(tab.id)} />
          </div>
        );
      } else if (isDownloadsUrl(tab.url)) {
        return (
          <div key={tab.id} className="history-page-shell" style={{ display: tab.isActive ? "flex" : "none", flex: 1, width: "100%", height: "100%" }}>
            <DownloadsPage onClose={() => closeTab(tab.id)} />
          </div>
        );
      } else if (isBookmarksUrl(tab.url)) {
        return (
          <div key={tab.id} className="history-page-shell" style={{ display: tab.isActive ? "flex" : "none", flex: 1, width: "100%", height: "100%" }}>
            <BookmarksPage onOpenUrl={(url) => addTab(url, { openerId: tab.id })} onClose={() => closeTab(tab.id)} />
          </div>
        );
      }
      return null;
    })}

    {activeTab && activeIsWeb && activeTab.error && (
      <div className="page-error">
        <span className="material-symbols-outlined page-error-icon">
          {activeTab.error.kind === "crash" ? "sentiment_dissatisfied" : activeTab.error.code === -106 ? "wifi_off" : "cloud_off"}
        </span>
        <h2>{activeTab.error.kind === "crash" ? "Aw, snap!" : "This site can’t be reached"}</h2>
        <p>
          {activeTab.error.kind === "crash"
            ? "Something went wrong while displaying this webpage."
            : friendlyLoadError(activeTab.error.code, hostnameOf(activeTab.error.url))}
        </p>
        {activeTab.error.kind === "load" && <code>{activeTab.error.description}</code>}
        <button type="button" className="page-error-button" onClick={() => reloadActiveTab()}>
          Reload
        </button>
      </div>
    )}

    <FindBar />
    <StatusBubble activeIsWeb={activeIsWeb} />
    <DownloadToasts />
    </div>
  );
}
