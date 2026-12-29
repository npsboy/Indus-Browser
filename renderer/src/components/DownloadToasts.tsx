import { OverlayPortal } from "../lib/overlay";
import { useChromeStore } from "../stores/chromeStore";

/** Download progress toasts, bottom right of the page; a finished one opens its folder. */
export default function DownloadToasts() {
  const downloads = useChromeStore((s) => s.downloads);
  if (downloads.length === 0) return null;

  return (
    <OverlayPortal slot="downloads" margin={34}>
    <div className="download-toast-list">
      {downloads.map((d) => (
        <div
          key={d.id}
          className={`download-toast${d.done ? (d.success ? ' download-toast-done' : ' download-toast-failed') : ''}`}
          onClick={() => d.done && d.success && d.path && window.api?.showItemInFolder(d.path)}
          title={d.done && d.success ? "Show in folder" : undefined}
        >
          <span className="material-symbols-outlined download-toast-icon">
            {!d.done ? "downloading" : d.success ? "check_circle" : "error"}
          </span>
          <div className="download-toast-body">
            <span className="download-toast-name">{d.filename}</span>
            <span className="download-toast-status">
              {!d.done ? (d.percent != null ? `${d.percent}%` : "Downloading…") : d.success ? "Done — click to show in folder" : "Failed"}
            </span>
            {!d.done && (
              <span className="download-toast-progress">
                <span
                  className={`download-toast-progress-fill${d.percent == null ? " indeterminate" : ""}`}
                  style={d.percent != null ? { width: `${d.percent}%` } : undefined}
                />
              </span>
            )}
          </div>
          <button
            type="button"
            className="download-toast-dismiss"
            aria-label="Dismiss"
            onClick={(e) => {
              e.stopPropagation();
              useChromeStore.setState((s) => ({ downloads: s.downloads.filter((x) => x.id !== d.id) }));
            }}
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
      ))}
    </div>
    </OverlayPortal>
  );
}
