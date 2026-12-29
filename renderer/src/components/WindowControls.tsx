import { useChromeStore } from "../stores/chromeStore";

/** Minimize / maximize / close, drawn by the app on Windows (the window is frameless). */
export default function WindowControls() {
  const isMaximized = useChromeStore((s) => s.isMaximized);
  return (
    <div className="window-controls window-controls-windows">
      <button className="win-control" onClick={() => window.api?.minimizeWindow?.()} title="Minimize">
        <svg width="10" height="10" viewBox="0 0 10 10"><rect x="1" y="4" width="8" height="1" fill="currentColor"/></svg>
      </button>
      <button className="win-control" onClick={() => window.api?.maximizeWindow?.()} title={isMaximized ? "Restore" : "Maximize"}>
        {isMaximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
            <rect x="1.5" y="3.5" width="5" height="5" />
            <path d="M3.5 3.5V1.5h5v5h-2" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10"><path d="M1,1v8h8V1H1z M8,8H2V2h6V8z" fill="currentColor"/></svg>
        )}
      </button>
      <button className="win-control win-close" onClick={() => window.api?.closeWindow?.()} title="Close">
        <svg width="10" height="10" viewBox="0 0 10 10"><path d="M10,1L9,0L5,4L1,0L0,1l4,4L0,9l1,1l4-4l4,4l1-1L6,5L10,1z" fill="currentColor"/></svg>
      </button>
    </div>
  );
}
