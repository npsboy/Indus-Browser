import { addTab, navigateActiveTabToUrl } from "../lib/tabActions";
import { BOOKMARKS_URL, isBookmarksUrl } from "../lib/internalUrls";
import { openSingletonTab } from "../lib/tabActions";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { useLocalData } from "../stores/localDataStore";
import { useSettingsStore } from "../stores/settingsStore";

/** A row of bookmarks under the toolbar (Settings > Appearance > Show bookmarks bar). */
export default function BookmarksBar() {
  const show = useSettingsStore((s) => s.settings?.showBookmarksBar);
  const bookmarks = useLocalData((s) => s.bookmarks);
  if (!show || IS_INCOGNITO) return null;

  return (
    <div className="bookmarks-bar">
      {bookmarks.length === 0 ? (
        <span className="bookmarks-bar-hint">Bookmarks you add (Ctrl+D) will show up here.</span>
      ) : (
        bookmarks.slice().reverse().map((b) => (
          <button
            key={b.id}
            type="button"
            className="bookmarks-bar-item"
            title={`${b.title}\n${b.url}`}
            onClick={() => navigateActiveTabToUrl(b.url, true)}
            onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); addTab(b.url); } }}
          >
            <span className="material-symbols-outlined">star</span>
            <span className="bookmarks-bar-label">{b.title}</span>
          </button>
        ))
      )}
      <button type="button" className="bookmarks-bar-item bookmarks-bar-all" onClick={() => openSingletonTab(BOOKMARKS_URL, isBookmarksUrl)}>
        <span className="material-symbols-outlined">folder_open</span>
        <span className="bookmarks-bar-label">All bookmarks</span>
      </button>
    </div>
  );
}
