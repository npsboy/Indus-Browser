import { useEffect, useMemo, useState } from "react";
import { useHistoryStore } from "../stores/historyStore";
import { useLocalData } from "../stores/localDataStore";
import { addTab, navigateActiveTabToUrl } from "../lib/tabActions";
import { hostnameOf } from "../lib/url";
import "./NewTabPage.css";
import "./NewTabShortcuts.css";
import logo from "../assets/logos/Logo-Orange.png";
import { useLoadingText } from "../hooks/useLoadingText";
import { searchEngineName } from "../lib/url";

type NewTabPageProps = {
  displayName: string;
  incognito?: boolean;
  onSearch: (query: string) => void | Promise<void>;
  routingError?: string | null;
  onOpenChat?: () => void;
};

// Incognito only. The toggle and proxy are shared by every incognito window.
function LocationMaskCard() {
  const [mask, setMask] = useState({ enabled: false, proxy: "" });
  const [proxyDraft, setProxyDraft] = useState("");
  const [proxyError, setProxyError] = useState(false);

  useEffect(() => {
    window.api?.getLocationMask().then((m) => {
      setMask(m);
      setProxyDraft(m.proxy);
    });
    return window.api?.onLocationMaskChanged((m) => {
      setMask(m);
      setProxyDraft(m.proxy);
    });
  }, []);

  const saveProxy = async () => {
    const value = proxyDraft.trim();
    if (value === mask.proxy) return;
    const next = await window.api?.setLocationMask({ proxy: value });
    if (!next) return;
    setMask(next);
    // The main process drops values it doesn't accept; show the field as rejected.
    setProxyError(next.proxy !== value);
    if (next.proxy === value) setProxyDraft(next.proxy);
  };

  return (
    <div className="new-tab-location-mask">
      <label
        className="new-tab-location-row"
        title="Blocks location access and masks timezone and language in this incognito session."
      >
        <span className="material-symbols-outlined" aria-hidden="true">location_off</span>
        <span>Hide my location</span>
        <input
          type="checkbox"
          role="switch"
          className="new-tab-switch"
          checked={mask.enabled}
          onChange={(event) => void window.api?.setLocationMask({ enabled: event.target.checked })}
        />
      </label>
      {mask.enabled && (
        <div className="new-tab-location-proxy">
          <input
            type="text"
            className={proxyError ? "invalid" : ""}
            placeholder="Proxy to hide your IP, e.g. socks5://127.0.0.1:9050"
            value={proxyDraft}
            spellCheck={false}
            onChange={(event) => { setProxyDraft(event.target.value); setProxyError(false); }}
            onBlur={() => void saveProxy()}
            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
          />
          <small>
            {proxyError
              ? "Use http://, https://, socks4:// or socks5:// followed by host:port."
              : mask.proxy
                ? "Your IP address is routed through this proxy. Pages won’t load if it’s unreachable."
                : "No proxy set, so websites can still see your IP address. Add a VPN or SOCKS5 proxy to hide it."}
          </small>
        </div>
      )}
    </div>
  );
}

type Tile = { key: string; url: string; title: string; record?: ShortcutRecord };

const MAX_TILES = 8;
const siteKey = (url: string) => hostnameOf(url).replace(/^www\./, "");

/** The editor for one tile: a name and an address. `record` is set when editing a saved shortcut. */
function ShortcutDialog({ initial, onSave, onClose }: { initial: { url: string; title: string }; onSave: (url: string, title: string) => Promise<boolean>; onClose: () => void }) {
  const [url, setUrl] = useState(initial.url);
  const [title, setTitle] = useState(initial.title);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!url.trim()) { setError("Enter a web address."); return; }
    if (await onSave(url.trim(), title.trim())) onClose();
    else setError("That doesn’t look like a web address.");
  };
  return (
    <div className="shortcut-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="shortcut-dialog" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <h2>{initial.url ? "Edit shortcut" : "Add shortcut"}</h2>
        <label>
          Name
          <input autoFocus value={title} maxLength={60} placeholder="e.g. Work mail" onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Address
          <input value={url} placeholder="example.com" spellCheck={false} onChange={(e) => { setUrl(e.target.value); setError(""); }} />
        </label>
        {error && <div className="shortcut-dialog-error">{error}</div>}
        <div className="shortcut-dialog-actions">
          <button type="button" className="shortcut-dialog-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="shortcut-dialog-btn primary">Save</button>
        </div>
      </form>
    </div>
  );
}

/**
 * Up to 8 tiles. Your own shortcuts come first; the remaining slots are filled with the sites you
 * visit most (letter tiles, so no network request is made). Any tile can be edited or removed: a
 * suggested one becomes yours when edited and is hidden when removed.
 */
function ShortcutTiles() {
  const records = useLocalData((s) => s.shortcuts);
  const history = useHistoryStore((s) => s.entries);
  const [editor, setEditor] = useState<{ record?: ShortcutRecord; url: string; title: string } | null>(null);

  const tiles = useMemo<Tile[]>(() => {
    const out: Tile[] = [];
    const seen = new Set<string>();
    for (const r of records) {
      if (r.hidden) { seen.add(siteKey(r.url)); continue; }
    }
    for (const r of [...records].reverse()) {
      if (r.hidden || out.length >= MAX_TILES) continue;
      out.push({ key: r.id, url: r.url, title: r.title || siteKey(r.url), record: r });
      seen.add(siteKey(r.url));
    }
    const counts = new Map<string, { url: string; n: number }>();
    for (const e of history) {
      const host = siteKey(e.url);
      if (!host) continue;
      const known = counts.get(host);
      if (known) known.n++;
      else counts.set(host, { url: `${new URL(e.url).origin}/`, n: 1 });
    }
    for (const [host, c] of [...counts.entries()].sort((a, b) => b[1].n - a[1].n)) {
      if (out.length >= MAX_TILES) break;
      if (seen.has(host)) continue;
      seen.add(host);
      out.push({ key: `auto:${host}`, url: c.url, title: host });
    }
    return out;
  }, [records, history]);

  const save = async (url: string, title: string) => {
    const api = window.api?.shortcuts;
    if (!api) return false;
    const done = editor?.record ? await api.update(editor.record.id, url, title) : await api.add(url, title);
    return !!done;
  };
  const remove = (tile: Tile) => {
    if (tile.record) window.api?.shortcuts.remove(tile.record.id);
    else window.api?.shortcuts.hideSite(tile.url);
  };

  return (
    <div className="new-tab-shortcuts">
      {tiles.map((t) => (
        <div key={t.key} className="new-tab-shortcut-wrap">
          <a
            href={t.url}
            className="new-tab-shortcut"
            title={t.url}
            onClick={(e) => { e.preventDefault(); navigateActiveTabToUrl(t.url, true); }}
            onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); addTab(t.url); } }}
          >
            <span className="new-tab-shortcut-letter">{(siteKey(t.url).charAt(0) || "?").toUpperCase()}</span>
            <span className="new-tab-shortcut-title">{t.title}</span>
          </a>
          <div className="new-tab-shortcut-tools">
            <button type="button" aria-label={`Edit ${t.title}`} title="Edit" onClick={() => setEditor({ record: t.record, url: t.url, title: t.record ? t.record.title : "" })}>
              <span className="material-symbols-outlined">edit</span>
            </button>
            <button type="button" aria-label={`Remove ${t.title}`} title="Remove" onClick={() => remove(t)}>
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
        </div>
      ))}
      {tiles.length < MAX_TILES && (
        <button type="button" className="new-tab-shortcut new-tab-shortcut-add" onClick={() => setEditor({ url: "", title: "" })}>
          <span className="new-tab-shortcut-letter"><span className="material-symbols-outlined">add</span></span>
          <span className="new-tab-shortcut-title">Add shortcut</span>
        </button>
      )}
      {editor && <ShortcutDialog initial={editor} onSave={save} onClose={() => setEditor(null)} />}
    </div>
  );
}

function NewTabPage({ displayName, incognito, onSearch, routingError, onOpenChat }: NewTabPageProps) {
  const [query, setQuery] = useState("");
  const [isRouting, setIsRouting] = useState(false);
  const loadingText = useLoadingText(isRouting);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed || isRouting) return;

    setIsRouting(true);
    try {
      await onSearch(trimmed);
      setQuery("");
    } finally {
      setIsRouting(false);
    }
  };

  return (
    <div className={`new-tab-page${incognito ? " incognito" : ""}`}>
      {onOpenChat && (
        <button
          type="button"
          className="new-tab-open-chat-button"
          title="Open chat"
          aria-label="Open chat"
          onClick={onOpenChat}
        >
          <span className="material-symbols-outlined">chat_bubble</span>
        </button>
      )}
      <div className="new-tab-content">
        {incognito ? (
          <div className="new-tab-heading">
            <span className="material-symbols-outlined new-tab-incognito-icon" aria-hidden="true">domino_mask</span>
            <h1>You’ve gone incognito</h1>
          </div>
        ) : (
          <div className="new-tab-heading">
            <img src={logo} alt="" className="new-tab-heading-logo" />
            <h1>{displayName ? `Welcome back, ${displayName}` : "Welcome back"}</h1>
          </div>
        )}
        <div className="new-tab-search-stack">
          <form className={`new-tab-search${isRouting ? " routing" : ""}`} onSubmit={handleSubmit}>
            <input
              className="new-tab-input"
              type="text"
              placeholder={incognito ? `Search ${searchEngineName()} or type a URL` : "Search, ask or assign tasks."}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoFocus
              readOnly={isRouting}
            />
            <button className="new-tab-submit" type="submit" aria-label="Search" disabled={isRouting}>
              {isRouting ? (
                <span className="new-tab-spinner" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none">
                  <path d="M12 19V5m-7 7l7-7 7 7" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              )}
            </button>
          </form>
          <div className="new-tab-loading" aria-live="polite">
            {isRouting ? (
              <span key="routing" className="new-tab-status new-tab-status-delayed">{loadingText}</span>
            ) : routingError ? (
              <span key="error" className="new-tab-status">{routingError}</span>
            ) : null}
          </div>
        </div>
        {!incognito && <ShortcutTiles />}
        {incognito && <LocationMaskCard />}
        {incognito && (
          <div className="new-tab-incognito-info">
            <p>
              Others who use this device won’t see your activity, so you can browse more privately.
              This won’t change how data is collected by the websites you visit or by your network.
            </p>
            <div className="new-tab-incognito-columns">
              <div>
                <h2>Indus won’t save</h2>
                <ul>
                  <li>Your browsing history</li>
                  <li>Cookies and site data</li>
                  <li>Information entered in forms</li>
                </ul>
              </div>
              <div>
                <h2>Your activity might still be visible to</h2>
                <ul>
                  <li>Websites you visit</li>
                  <li>Your employer or school</li>
                  <li>Your internet service provider</li>
                </ul>
              </div>
            </div>
            <p className="new-tab-incognito-note">
              Downloads you save stay on your device. Cookies and site data are deleted when you close all incognito windows.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

export default NewTabPage;
