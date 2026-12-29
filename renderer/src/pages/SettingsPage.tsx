import { useEffect, useRef, useState, type ReactNode } from "react";
import "./CookiesPage.css";
import "./SettingsPage.css";
import { SEARCH_ENGINES } from "../lib/url";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { useLocalData } from "../stores/localDataStore";
import { deleteAllSidebarSessions } from "../stores/sessionsStore";
import { APPROVAL_MODE_ALWAYS_ON, APPROVAL_MODE_INFO, APPROVAL_MODE_ORDER } from "../lib/approvalMode";

type SettingsPageProps = {
  settings: BrowserSettings | null;
  /** From indus://settings#<section>: scrolled into view. */
  section?: string;
  onClose?: () => void;
};

const SHIELD_OPTIONS: { key: keyof BrowserSettings["shields"]; label: string; detail: string }[] = [
  { key: "blockTrackers", label: "Block trackers & ads", detail: "Blocks ads, trackers and the empty ad slots they leave behind, using the EasyList, EasyPrivacy and uBlock filter lists (updated weekly)." },
  { key: "upgradeHttps", label: "Upgrade connections to HTTPS", detail: "Loads sites over HTTPS when they support it, falling back to HTTP when they don’t." },
  { key: "blockThirdPartyCookies", label: "Block third-party cookies", detail: "Sites you visit can keep their own cookies; embedded third parties can’t follow you across sites." },
  { key: "sendGpc", label: "Send Global Privacy Control", detail: "Tells sites not to sell or share your data (Sec-GPC and Do Not Track)." },
  { key: "preventWebRtcLeak", label: "Prevent WebRTC IP leaks", detail: "Video calls only use your public network interface, so pages can’t read your local IP addresses." },
];

const DNS_PROVIDERS: { value: BrowserSettings["secureDns"]["provider"]; label: string }[] = [
  { value: "cloudflare", label: "Cloudflare (1.1.1.1)" },
  { value: "quad9", label: "Quad9" },
  { value: "google", label: "Google Public DNS" },
  { value: "mullvad", label: "Mullvad" },
  { value: "custom", label: "Custom…" },
];

function save(patch: DeepPartial<BrowserSettings>) {
  void window.api?.updateSettings(patch);
}

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h2>{title}</h2>
      {subtitle && <p className="settings-section-subtitle">{subtitle}</p>}
      <div className="cookies-list">{children}</div>
    </section>
  );
}

function Row({ label, detail, children }: { label: string; detail?: string; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {detail && <div className="settings-row-detail">{detail}</div>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`settings-toggle${checked ? " on" : ""}`} onClick={() => onChange(!checked)}>
      <span className="settings-toggle-knob" />
    </button>
  );
}

/** A text field that saves when it loses focus or Enter is pressed. Callers key it by `value` so it resets when the saved value changes. */
function DraftInput({ value, placeholder, onCommit, wide }: { value: string; placeholder?: string; onCommit: (value: string) => void; wide?: boolean }) {
  const [draft, setDraft] = useState(value);
  const commit = () => {
    if (draft.trim() !== value) onCommit(draft.trim());
  };
  return (
    <input
      type="text"
      className={`settings-input${wide ? " wide" : ""}`}
      value={draft}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
    />
  );
}

function DomainList({ domains, onChange, placeholder, empty }: { domains: string[]; onChange: (next: string[]) => void; placeholder: string; empty: string }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const entries = draft.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean);
    if (entries.length) onChange([...domains, ...entries]);
    setDraft("");
  };
  return (
    <div className="settings-domains">
      <div className="settings-domains-add">
        <input
          type="text"
          className="settings-input wide"
          value={draft}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <button type="button" className="settings-btn" onClick={add} disabled={!draft.trim()}>Add</button>
      </div>
      {domains.length === 0 ? (
        <div className="settings-domains-empty">{empty}</div>
      ) : (
        <ul className="settings-domain-list">
          {domains.map((domain) => (
            <li key={domain}>
              <span>{domain}</span>
              <button type="button" className="cookies-icon-btn small" aria-label={`Remove ${domain}`} title="Remove" onClick={() => onChange(domains.filter((d) => d !== domain))}>
                <span className="material-symbols-outlined">close</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}


const AVATARS: Record<string, string> = {
  amber: "#d9a441", rose: "#e05d7a", violet: "#8b6ce0", blue: "#4a8fe0", teal: "#2fb5a6", green: "#5bb66a", slate: "#7a8290",
};

function ProfileSection({ settings }: { settings: BrowserSettings }) {
  const name = settings.profile.name;
  return (
    <Section title="Profile" subtitle="Just you, on this computer. There are no accounts yet; this stays local.">
      <Row label="Your name" detail="Shown on the New Tab page.">
        <DraftInput key={name} value={name} placeholder="Your name" onCommit={(value) => save({ profile: { name: value } })} />
      </Row>
      <Row label="Avatar colour">
        <div className="settings-avatars">
          <span className="settings-avatar-preview" style={{ background: AVATARS[settings.profile.avatar] }}>{(name || "?").trim().charAt(0).toUpperCase() || "?"}</span>
          {Object.entries(AVATARS).map(([key, color]) => (
            <button key={key} type="button" aria-label={key} title={key} className={`settings-swatch${settings.profile.avatar === key ? " on" : ""}`} style={{ background: color }} onClick={() => save({ profile: { avatar: key } })} />
          ))}
        </div>
      </Row>
    </Section>
  );
}

function AppearanceSection({ settings }: { settings: BrowserSettings }) {
  return (
    <Section title="Appearance">
      <Row label="Theme" detail="Light, dark, or match your system. Websites that support it follow along.">
        <select className="settings-select" value={settings.theme} onChange={(e) => save({ theme: e.target.value as BrowserSettings["theme"] })}>
          <option value="system">System</option>
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </Row>
      <Row label="Show bookmarks bar" detail="A row of your bookmarks under the address bar.">
        <Toggle label="Show bookmarks bar" checked={settings.showBookmarksBar} onChange={(value) => save({ showBookmarksBar: value })} />
      </Row>
      {!IS_INCOGNITO && (
        <Row label="New Tab shortcuts" detail="Add, edit or remove tiles right on the New Tab page. This puts them back to your most visited sites.">
          <button type="button" className="settings-btn" onClick={() => window.api?.shortcuts.reset()}>Reset shortcuts</button>
        </Row>
      )}
      <Row label="Show home button">
        <Toggle label="Show home button" checked={settings.showHomeButton} onChange={(value) => save({ showHomeButton: value })} />
      </Row>
    </Section>
  );
}

function StartupSection({ settings }: { settings: BrowserSettings }) {
  return (
    <Section title="On startup">
      <Row label="When Indus opens">
        <select className="settings-select" value={settings.startup} onChange={(e) => save({ startup: e.target.value as BrowserSettings["startup"] })}>
          <option value="restore">Continue where I left off</option>
          <option value="newtab">Open the New Tab page</option>
          <option value="home">Open my home page</option>
        </select>
      </Row>
      <Row label="Home page" detail="Used by the home button and “Open my home page”. Leave empty for the New Tab page.">
        <DraftInput key={settings.homePage} wide value={settings.homePage} placeholder="https://example.com" onCommit={(homePage) => save({ homePage })} />
      </Row>
    </Section>
  );
}

function DownloadsSection({ settings }: { settings: BrowserSettings }) {
  const { askWhere, folder } = settings.downloads;
  return (
    <Section title="Downloads">
      <Row label="Download location" detail={folder || "Your system Downloads folder"}>
        <div className="settings-inline">
          <button type="button" className="settings-btn" onClick={() => window.api?.downloads.chooseFolder().then((picked) => picked && save({ downloads: { folder: picked } }))}>Change…</button>
          {folder && <button type="button" className="settings-btn" onClick={() => save({ downloads: { folder: "" } })}>Reset</button>}
        </div>
      </Row>
      <Row label="Ask where to save each file">
        <Toggle label="Ask where to save each file" checked={askWhere} onChange={(value) => save({ downloads: { askWhere: value } })} />
      </Row>
    </Section>
  );
}

function MemorySection({ settings }: { settings: BrowserSettings }) {
  const notes = useLocalData((s) => s.memory);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const add = () => {
    if (!draft.trim()) return;
    void window.api?.memory.add(draft.trim());
    setDraft("");
  };
  return (
    <Section title="Memory" subtitle="Things the chat and the agent should know about you. Kept on this computer, never used in incognito. Ask the chat to “remember …” and it will add to this list.">
      <Row label="Use memory" detail="Share these notes with the chat and the agent so they can personalise their help.">
        <Toggle label="Use memory" checked={settings.memoryEnabled} onChange={(value) => save({ memoryEnabled: value })} />
      </Row>
      <div className="settings-domains">
        <div className="settings-domains-add">
          <input type="text" className="settings-input wide" maxLength={300} value={draft} placeholder="e.g. I’m vegetarian · I live in Pune · Keep answers short" onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
          <button type="button" className="settings-btn" onClick={add} disabled={!draft.trim()}>Add</button>
        </div>
        {notes.length === 0 ? (
          <div className="settings-domains-empty">Nothing saved yet.</div>
        ) : (
          <ul className="settings-domain-list settings-memory-list">
            {notes.map((note) => (
              <li key={note.id}>
                {editing === note.id ? (
                  <input
                    autoFocus
                    className="settings-input wide"
                    maxLength={300}
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onBlur={() => { if (editDraft.trim() && editDraft.trim() !== note.text) window.api?.memory.update(note.id, editDraft.trim()); setEditing(null); }}
                    onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); else if (e.key === "Escape") setEditing(null); }}
                  />
                ) : (
                  <span onDoubleClick={() => { setEditing(note.id); setEditDraft(note.text); }}>{note.text}</span>
                )}
                <button type="button" className="cookies-icon-btn small" title="Edit" aria-label="Edit note" onClick={() => { setEditing(note.id); setEditDraft(note.text); }}>
                  <span className="material-symbols-outlined">edit</span>
                </button>
                <button type="button" className="cookies-icon-btn small" title="Delete" aria-label="Delete note" onClick={() => window.api?.memory.remove(note.id)}>
                  <span className="material-symbols-outlined">close</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {notes.length > 0 && (
          <button type="button" className="settings-btn danger" onClick={() => { if (window.confirm("Delete everything in memory?")) window.api?.memory.clear(); }}>Clear memory</button>
        )}
      </div>
    </Section>
  );
}

function AboutSection() {
  const [about, setAbout] = useState<{ version: string; electron: string; chrome: string; userData: string } | null>(null);
  useEffect(() => { window.api?.getAbout().then(setAbout).catch(() => {}); }, []);
  return (
    <Section title="About Indus">
      {about && (
        <Row label={`Indus Browser ${about.version}`} detail={`Chromium ${about.chrome} · Electron ${about.electron}`}>
          <button type="button" className="settings-btn" onClick={() => window.api?.showItemInFolder(about.userData)}>Open data folder</button>
        </Row>
      )}
      <Row label="Reset settings" detail="Puts every setting on this page back to its default. Bookmarks, history and memory are kept.">
        <button type="button" className="settings-btn danger" onClick={() => { if (window.confirm("Reset all settings to their defaults?")) void window.api?.resetSettings(); }}>Reset settings</button>
      </Row>
    </Section>
  );
}

const RANGES: { label: string; ms: number }[] = [
  { label: "Last hour", ms: 60 * 60 * 1000 },
  { label: "Last 24 hours", ms: 24 * 60 * 60 * 1000 },
  { label: "Last 7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  { label: "All time", ms: 0 },
];

function ClearDataSection() {
  const [range, setRange] = useState(RANGES[3].ms);
  const [what, setWhat] = useState({ history: true, downloads: true, chats: false, cookies: false, cache: true });
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const anything = Object.values(what).some(Boolean);
  const flag = (key: keyof typeof what, label: string, detail?: string) => (
    <label className="settings-check">
      <input type="checkbox" checked={what[key]} onChange={(e) => setWhat({ ...what, [key]: e.target.checked })} />
      <span>{label}{detail && <em> — {detail}</em>}</span>
    </label>
  );
  const clear = async () => {
    setBusy(true);
    try {
      await window.api?.clearBrowsingData({ ...what, since: range ? Date.now() - range : 0 });
      setStatus("Done.");
    } catch {
      setStatus("Something went wrong.");
    }
    setBusy(false);
    window.setTimeout(() => setStatus(""), 4000);
  };
  return (
    <Section title="Clear browsing data" subtitle="Remove what Indus has stored on this computer.">
      <Row label="Time range">
        <select className="settings-select" value={range} onChange={(e) => setRange(Number(e.target.value))}>
          {RANGES.map((r) => <option key={r.label} value={r.ms}>{r.label}</option>)}
        </select>
      </Row>
      <div className="settings-checks">
        {flag("history", "Browsing history")}
        {flag("downloads", "Download list", "files stay on disk")}
        {flag("chats", "Chat and agent conversations")}
        {flag("cookies", "Cookies and site data", "always all time; signs you out of sites")}
        {flag("cache", "Cached images and files", "always all time")}
      </div>
      <div className="settings-inline">
        <button type="button" className="settings-btn danger" disabled={!anything || busy} onClick={clear}>Clear data</button>
        {status && <span className="settings-status">{status}</span>}
      </div>
      <Row label="Delete all chats" detail="Removes every conversation in the sidebar and the chat page.">
        <button type="button" className="settings-btn danger" onClick={() => { if (window.confirm("Delete all conversations? This can't be undone.")) deleteAllSidebarSessions(); }}>Delete all chats</button>
      </Row>
    </Section>
  );
}

type SettingsTab = "general" | "privacy" | "agent" | "network" | "about";
const SETTINGS_TABS: { id: SettingsTab; label: string; icon: string }[] = [
  { id: "general", label: "General", icon: "tune" },
  { id: "privacy", label: "Privacy & security", icon: "shield" },
  { id: "agent", label: "Agent & memory", icon: "smart_toy" },
  { id: "network", label: "Network", icon: "lan" },
  { id: "about", label: "About", icon: "info" },
];

export default function SettingsPage({ settings, section, onClose }: SettingsPageProps) {
  // INDUS_APPROVAL_MODE, when set, overrides the Approval mode setting for this launch.
  const [approvalOverride, setApprovalOverride] = useState<ApprovalMode | null>(null);
  useEffect(() => {
    window.api?.getApprovalModeOverride().then(setApprovalOverride).catch(() => {});
  }, []);

  const visibleTabs = SETTINGS_TABS.filter((t) => !(IS_INCOGNITO && t.id === "agent"));
  const [tab, setTab] = useState<SettingsTab>(section === "clear" ? "privacy" : "general");
  // indus://settings#clear (Clear browsing data) opens Privacy and brings that section into view.
  const clearRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (section === "clear") setTab("privacy");
  }, [section]);
  useEffect(() => {
    if (section === "clear" && tab === "privacy" && settings) clearRef.current?.scrollIntoView({ block: "start" });
  }, [section, tab, settings]);

  return (
    <div className="cookies-page">
      <div className="cookies-inner settings-inner">
        <div className="cookies-header">
          <div>
            <h1>Settings &amp; Shields</h1>
            <p className="cookies-subtitle">Your browser, your rules. These apply to regular and incognito windows.</p>
          </div>
          <div className="cookies-header-actions">
            {onClose && (
              <button type="button" className="cookies-icon-btn" onClick={onClose} title="Close" aria-label="Close">
                <span className="material-symbols-outlined">close</span>
              </button>
            )}
          </div>
        </div>

        {!settings ? (
          <div className="cookies-empty">Loading…</div>
        ) : (
          <div className="settings-layout">
            <nav className="settings-nav" aria-label="Settings sections">
              {visibleTabs.map((t) => (
                <button key={t.id} type="button" className={`settings-nav-item${tab === t.id ? " active" : ""}`} onClick={() => setTab(t.id)}>
                  <span className="material-symbols-outlined">{t.icon}</span>
                  {t.label}
                </button>
              ))}
            </nav>
            <div className="settings-content">
              {tab === "general" && (
                <>
                  {!IS_INCOGNITO && <ProfileSection settings={settings} />}
                  <AppearanceSection settings={settings} />
                  {!IS_INCOGNITO && <StartupSection settings={settings} />}
            <Section title="Search">
              <Row label="Search engine" detail="Used by the address bar and “Search for…” in menus.">
                <select className="settings-select" value={settings.searchEngine} onChange={(e) => save({ searchEngine: e.target.value as SearchEngine })}>
                  {(Object.keys(SEARCH_ENGINES) as SearchEngine[]).map((engine) => (
                    <option key={engine} value={engine}>{SEARCH_ENGINES[engine].name}</option>
                  ))}
                </select>
              </Row>
            </Section>
                  {!IS_INCOGNITO && <DownloadsSection settings={settings} />}
                </>
              )}
              {tab === "privacy" && (
                <>
            <Section title="Shields" subtitle="Privacy protections on by default. Turn any of them off, or turn Shields off for one site from the address bar.">
              {SHIELD_OPTIONS.map((option) => (
                <Row key={option.key} label={option.label} detail={option.detail}>
                  <Toggle label={option.label} checked={settings.shields[option.key]} onChange={(value) => save({ shields: { [option.key]: value } })} />
                </Row>
              ))}
            </Section>
            <Section title="Sites with Shields off" subtitle="Shields are skipped entirely on these sites, e.g. ones that break with blocking on.">
              <div className="settings-row block">
                <DomainList
                  domains={settings.shieldsDownSites}
                  onChange={(next) => save({ shieldsDownSites: next })}
                  placeholder="example.com"
                  empty="Shields are up everywhere."
                />
              </div>
            </Section>
            <Section title="Custom block list" subtitle="Extra domains to block when they load as a third party, on top of the built-in filter lists.">
              <div className="settings-row block">
                <DomainList
                  domains={settings.customBlockList}
                  onChange={(next) => save({ customBlockList: next })}
                  placeholder="tracker.example.com"
                  empty="No custom entries."
                />
              </div>
            </Section>
                  {!IS_INCOGNITO && <div ref={clearRef}><ClearDataSection /></div>}
                </>
              )}
              {tab === "agent" && (
                <>
            <Section title="Agent" subtitle="How the agent and the chat ask before acting for you.">
              <Row
                label="Approval mode"
                detail={approvalOverride
                  ? `Set to ${APPROVAL_MODE_INFO[approvalOverride].label} by INDUS_APPROVAL_MODE for this launch. ${APPROVAL_MODE_INFO[approvalOverride].detail}`
                  : APPROVAL_MODE_INFO[settings.approvalMode].detail}
              >
                <select
                  className="settings-select"
                  value={approvalOverride ?? settings.approvalMode}
                  disabled={!!approvalOverride}
                  onChange={(e) => save({ approvalMode: e.target.value as ApprovalMode })}
                >
                  {APPROVAL_MODE_ORDER.map((mode) => (
                    <option key={mode} value={mode}>{APPROVAL_MODE_INFO[mode].label}</option>
                  ))}
                </select>
              </Row>
              <div className="settings-row block">
                <ul className="settings-approval-levels">
                  {APPROVAL_MODE_ORDER.map((mode) => (
                    <li key={mode}><strong>{APPROVAL_MODE_INFO[mode].label}:</strong> {APPROVAL_MODE_INFO[mode].detail}</li>
                  ))}
                </ul>
                <p className="settings-approval-note">{APPROVAL_MODE_ALWAYS_ON}</p>
              </div>
            </Section>
                  {!IS_INCOGNITO && <MemorySection settings={settings} />}
                </>
              )}
              {tab === "network" && (
                <>
            <Section title="Network" subtitle="Choose how this browser resolves and routes your traffic.">
              <Row label="Secure DNS" detail="Encrypts DNS lookups (DNS-over-HTTPS). “Automatic” falls back to your network’s DNS if the provider can’t be reached; “Always” never does.">
                <select className="settings-select" value={settings.secureDns.mode} onChange={(e) => save({ secureDns: { mode: e.target.value as BrowserSettings["secureDns"]["mode"] } })}>
                  <option value="off">Off</option>
                  <option value="automatic">Automatic</option>
                  <option value="secure">Always</option>
                </select>
              </Row>
              {settings.secureDns.mode !== "off" && (
                <Row label="DNS provider">
                  <select className="settings-select" value={settings.secureDns.provider} onChange={(e) => save({ secureDns: { provider: e.target.value as BrowserSettings["secureDns"]["provider"] } })}>
                    {DNS_PROVIDERS.map((p) => (
                      <option key={p.value} value={p.value}>{p.label}</option>
                    ))}
                  </select>
                </Row>
              )}
              {settings.secureDns.mode !== "off" && settings.secureDns.provider === "custom" && (
                <Row label="Custom DoH URL" detail="Must start with https://">
                  <DraftInput key={settings.secureDns.customUrl} wide value={settings.secureDns.customUrl} placeholder="https://dns.example/dns-query" onCommit={(customUrl) => save({ secureDns: { customUrl } })} />
                </Row>
              )}
              <Row label="Proxy" detail="Use the system proxy, connect directly, or route through a proxy you choose.">
                <select className="settings-select" value={settings.proxy.mode} onChange={(e) => save({ proxy: { mode: e.target.value as BrowserSettings["proxy"]["mode"] } })}>
                  <option value="system">System settings</option>
                  <option value="direct">No proxy</option>
                  <option value="custom">Custom</option>
                </select>
              </Row>
              {settings.proxy.mode === "custom" && (
                <>
                  <Row label="Proxy server" detail="e.g. socks5://127.0.0.1:9050 or http=proxy:8080;https=proxy:8443">
                    <DraftInput key={settings.proxy.rules} wide value={settings.proxy.rules} placeholder="socks5://host:port" onCommit={(rules) => save({ proxy: { rules } })} />
                  </Row>
                  <Row label="Bypass for" detail="Comma-separated hosts that skip the proxy.">
                    <DraftInput key={settings.proxy.bypass} wide value={settings.proxy.bypass} placeholder="<local>, *.internal.example" onCommit={(bypass) => save({ proxy: { bypass } })} />
                  </Row>
                </>
              )}
            </Section>
                </>
              )}
              {tab === "about" && <AboutSection />}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
