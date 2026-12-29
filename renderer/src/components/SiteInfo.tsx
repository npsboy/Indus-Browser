import { useRef } from "react";
import { OverlayPortal } from "../lib/overlay";
import { useDismiss } from "../hooks/useDismiss";
import { COOKIES_URL, isCookiesUrl, isInternalUrl } from "../lib/internalUrls";
import { hostnameOf, siteOf } from "../lib/url";
import { changeActiveZoom, clearActiveSiteData, closeSiteInfo, openSingletonTab, openSiteInfo, toggleShieldsForActiveSite } from "../lib/tabActions";
import { useChromeStore } from "../stores/chromeStore";
import { useTabsStore } from "../stores/tabsStore";

/** The address bar's site button (tune / "Not secure") and its popover: connection, shields, cookies, zoom. */
export default function SiteInfo({ addressFocused }: { addressFocused: boolean }) {
  const siteInfo = useChromeStore((s) => s.siteInfo);
  const activeTab = useTabsStore((s) => s.tabsState.tabs.find((t) => t.isActive));
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(siteInfo !== null, ref, closeSiteInfo);

  const activeIsWeb = Boolean(activeTab && !isInternalUrl(activeTab.url));
  const activeIsSecure = Boolean(activeTab?.url.startsWith("https://"));
  const zoomPercent = Math.round((activeTab?.zoom ?? 1) * 100);

  return (
    <div className="site-info-anchor" ref={ref}>
      {activeIsWeb && !addressFocused ? (
        <button
          type="button"
          className={`site-info-button${activeIsSecure ? "" : " insecure"}${siteInfo ? " open" : ""}`}
          onClick={() => (siteInfo ? closeSiteInfo() : openSiteInfo())}
          title="View site information"
        >
          <span className="material-symbols-outlined">{activeIsSecure ? "tune" : "info"}</span>
          {!activeIsSecure && <span className="site-info-label">Not secure</span>}
        </button>
      ) : (
        <span className="address-search-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" fill="none" />
            <path d="M16.5 16.5L21 21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </span>
      )}

      {siteInfo && activeTab && (
        <OverlayPortal slot="site-info" margin={{ top: 8, right: 42, bottom: 58, left: 42 }}>
        <div className="popover site-info-popover" role="dialog">
          <div className="popover-title">{hostnameOf(activeTab.url)}</div>
          <div className="site-info-row">
            <span className={`material-symbols-outlined site-info-row-icon${activeIsSecure ? " secure" : " warn"}`}>
              {activeIsSecure ? "lock" : "warning"}
            </span>
            <div className="site-info-row-text">
              <div>{activeIsSecure ? "Connection is secure" : "Your connection to this site is not secure"}</div>
              <div className="site-info-row-sub">
                {activeIsSecure
                  ? "Information you send to this site is encrypted in transit."
                  : "Don’t enter passwords or payment details on this site."}
              </div>
            </div>
          </div>
          {siteInfo.shields?.site && (
            <div className="site-info-row">
              <span className={`material-symbols-outlined site-info-row-icon${siteInfo.shields.shieldsUp ? " secure" : ""}`}>
                {siteInfo.shields.shieldsUp ? "shield" : "remove_moderator"}
              </span>
              <div className="site-info-row-text">
                <div>Shields are {siteInfo.shields.shieldsUp ? "up" : "down"} for this site</div>
                <div className="site-info-row-sub">
                  {siteInfo.shields.shieldsUp
                    ? `${siteInfo.shields.blocked} tracker${siteInfo.shields.blocked === 1 ? "" : "s"} & ads blocked on this page`
                    : "Trackers, ads and cookie protections are off here"}
                </div>
              </div>
              <button type="button" className="popover-text-btn" onClick={toggleShieldsForActiveSite}>
                {siteInfo.shields.shieldsUp ? "Turn off" : "Turn on"}
              </button>
            </div>
          )}
          <button
            type="button"
            className="site-info-row clickable"
            onClick={() => {
              const host = hostnameOf(activeTab.url);
              closeSiteInfo();
              openSingletonTab(`${COOKIES_URL}?site=${encodeURIComponent(siteOf(host))}`, isCookiesUrl);
            }}
          >
            <span className="material-symbols-outlined site-info-row-icon">cookie</span>
            <div className="site-info-row-text">
              <div>Cookies and site data</div>
              <div className="site-info-row-sub">
                {siteInfo.cookies === null ? "Counting…" : `${siteInfo.cookies} cookie${siteInfo.cookies === 1 ? "" : "s"} in use`}
              </div>
            </div>
            <span className="material-symbols-outlined site-info-chevron">chevron_right</span>
          </button>
          {zoomPercent !== 100 && (
            <div className="site-info-row">
              <span className="material-symbols-outlined site-info-row-icon">zoom_in</span>
              <div className="site-info-row-text">
                <div>Zoom {zoomPercent}%</div>
              </div>
              <button type="button" className="popover-text-btn" onClick={() => changeActiveZoom(0)}>Reset</button>
            </div>
          )}
          <div className="popover-footer">
            <button
              type="button"
              className={`popover-danger-btn${siteInfo.confirmClear ? " confirm" : ""}`}
              onClick={clearActiveSiteData}
            >
              {siteInfo.confirmClear ? "Click again to delete and reload" : "Delete data for this site"}
            </button>
          </div>
        </div>
        </OverlayPortal>
      )}
    </div>
  );
}
