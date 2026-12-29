import { useMemo, useState } from "react";
import "./HistoryPage.css";
import "./LocalPages.css";
import { useLocalData } from "../stores/localDataStore";

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (same(date, today)) return "Today";
  if (same(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

function statusText(d: DownloadRecord): string {
  const sizes = d.totalBytes > 0 ? `${formatBytes(d.receivedBytes)} of ${formatBytes(d.totalBytes)}` : formatBytes(d.receivedBytes);
  switch (d.state) {
    case "completed": return formatBytes(d.totalBytes || d.receivedBytes);
    case "paused": return `Paused · ${sizes}`;
    case "progressing": return `Downloading · ${sizes}`;
    case "cancelled": return "Cancelled";
    default: return "Failed or interrupted";
  }
}

const api = () => window.api?.downloads;

export default function DownloadsPage({ onClose }: { onClose?: () => void }) {
  const downloads = useLocalData((s) => s.downloads);
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? downloads.filter((d) => d.filename.toLowerCase().includes(q) || d.url.toLowerCase().includes(q)) : downloads;
    const map = new Map<string, DownloadRecord[]>();
    for (const d of list) {
      const label = dayLabel(d.startedAt);
      map.set(label, [...(map.get(label) ?? []), d]);
    }
    return [...map.entries()];
  }, [downloads, query]);

  return (
    <div className="history-page">
      <div className="history-header">
        <h1>Downloads</h1>
        <div className="history-header-actions">
          <input className="history-search-input" type="text" placeholder="Search downloads" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="button" className="history-clear-btn" onClick={() => api()?.clear()}>Clear list</button>
          {onClose && (
            <button type="button" className="history-close-btn" onClick={onClose} aria-label="Close downloads">
              <span className="material-symbols-outlined">close</span>
            </button>
          )}
        </div>
      </div>

      <div className="history-list">
        {groups.length === 0 ? (
          <div className="history-empty">{downloads.length ? "No downloads match your search." : "Files you download will show up here."}</div>
        ) : (
          groups.map(([label, items]) => (
            <div key={label} className="history-day-group">
              <div className="history-day-label">{label}</div>
              {items.map((d) => {
                const percent = d.totalBytes > 0 ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100)) : null;
                const live = d.state === "progressing" || d.state === "paused";
                return (
                  <div key={d.id} className="history-item local-item">
                    <span className="material-symbols-outlined local-item-icon">
                      {d.state === "completed" ? "draft" : live ? "downloading" : "error"}
                    </span>
                    <div className="local-item-body">
                      <span
                        className={`history-item-title local-item-link${d.state === "completed" ? "" : " muted"}${d.state === "cancelled" || d.state === "interrupted" ? " struck" : ""}`}
                        onClick={() => d.state === "completed" && api()?.action(d.id, "open")}
                      >
                        {d.filename}
                      </span>
                      <span className="history-item-url">{d.url}</span>
                      <span className="local-item-status">{statusText(d)}</span>
                      {live && (
                        <span className="local-progress"><span className={`local-progress-fill${percent == null ? " indeterminate" : ""}`} style={percent != null ? { width: `${percent}%` } : undefined} /></span>
                      )}
                    </div>
                    <div className="local-actions">
                      {d.state === "progressing" && <button type="button" className="local-btn" title="Pause" onClick={() => api()?.action(d.id, "pause")}><span className="material-symbols-outlined">pause</span></button>}
                      {d.state === "paused" && <button type="button" className="local-btn" title="Resume" onClick={() => api()?.action(d.id, "resume")}><span className="material-symbols-outlined">play_arrow</span></button>}
                      {live && <button type="button" className="local-btn" title="Cancel" onClick={() => api()?.action(d.id, "cancel")}><span className="material-symbols-outlined">cancel</span></button>}
                      {d.path && d.state === "completed" && <button type="button" className="local-btn" title="Show in folder" onClick={() => api()?.action(d.id, "show")}><span className="material-symbols-outlined">folder_open</span></button>}
                      {!live && <button type="button" className="local-btn" title="Remove from list" onClick={() => api()?.action(d.id, "remove")}><span className="material-symbols-outlined">close</span></button>}
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
