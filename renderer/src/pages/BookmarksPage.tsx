import { useMemo, useState } from "react";
import "./HistoryPage.css";
import "./LocalPages.css";
import { useLocalData } from "../stores/localDataStore";
import { formatDisplayUrl } from "../lib/url";

type BookmarksPageProps = {
  onOpenUrl: (url: string) => void;
  onClose?: () => void;
};

export default function BookmarksPage({ onOpenUrl, onClose }: BookmarksPageProps) {
  const bookmarks = useLocalData((s) => s.bookmarks);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? bookmarks.filter((b) => b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q)) : bookmarks;
  }, [bookmarks, query]);

  const commitRename = (id: string) => {
    if (draft.trim()) window.api?.bookmarks.rename(id, draft.trim());
    setEditing(null);
  };

  return (
    <div className="history-page">
      <div className="history-header">
        <h1>Bookmarks</h1>
        <div className="history-header-actions">
          <input className="history-search-input" type="text" placeholder="Search bookmarks" value={query} onChange={(e) => setQuery(e.target.value)} />
          {onClose && (
            <button type="button" className="history-close-btn" onClick={onClose} aria-label="Close bookmarks">
              <span className="material-symbols-outlined">close</span>
            </button>
          )}
        </div>
      </div>

      <div className="history-list">
        {list.length === 0 ? (
          <div className="history-empty">{bookmarks.length ? "No bookmarks match your search." : "No bookmarks yet. Press Ctrl+D or click the star in the address bar to save a page."}</div>
        ) : (
          list.map((b) => (
            <div key={b.id} className="history-item local-item" onClick={() => editing !== b.id && onOpenUrl(b.url)}>
              <span className="material-symbols-outlined local-item-icon">star</span>
              <div className="local-item-body">
                {editing === b.id ? (
                  <input
                    className="history-search-input local-rename"
                    autoFocus
                    value={draft}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => commitRename(b.id)}
                    onKeyDown={(e) => { if (e.key === "Enter") commitRename(b.id); else if (e.key === "Escape") setEditing(null); }}
                  />
                ) : (
                  <span className="history-item-title">{b.title}</span>
                )}
                <span className="history-item-url">{formatDisplayUrl(b.url)}</span>
              </div>
              <div className="local-actions">
                <button type="button" className="local-btn" title="Rename" onClick={(e) => { e.stopPropagation(); setDraft(b.title); setEditing(b.id); }}>
                  <span className="material-symbols-outlined">edit</span>
                </button>
                <button type="button" className="local-btn" title="Remove" onClick={(e) => { e.stopPropagation(); window.api?.bookmarks.remove(b.id); }}>
                  <span className="material-symbols-outlined">delete</span>
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
