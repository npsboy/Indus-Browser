import { useEffect, useLayoutEffect, useRef } from "react";

export type DevToolsRequest = {
  open: boolean;
  /** Bumped on every open/inspect request so repeat requests re-fire. */
  seq: number;
  inspectAt?: { x: number; y: number };
};

type DevToolsPanelProps = {
  tabId: string;
  request: DevToolsRequest;
  visible: boolean;
  width: number;
  onClose: () => void;
  onResizeStart: (clientX: number) => void;
};

/**
 * Docked DevTools for a single tab. The DevTools frontend runs in a view main owns
 * (TabManager.openDevtools), bound to the tab's page via setDevToolsWebContents, so it
 * inspects only that page, never the browser UI. This panel draws the header and resizer
 * and reports where the frontend view goes (the placeholder below it).
 */
export default function DevToolsPanel({ tabId, request, visible, width, onClose, onResizeStart }: DevToolsPanelProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!request.open) return;
    window.api?.tabs.openDevTools(tabId, request.inspectAt);
    // Only a new request should re-fire.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.open, request.seq]);

  // Keep main's view on the placeholder (or hidden while the panel is). Checked after every
  // render too, since the panel can move without resizing (the sidebar opening, ...).
  const lastSentRef = useRef("");
  const report = () => {
    const host = hostRef.current;
    let rect: { x: number; y: number; width: number; height: number } | null = null;
    if (host && visible) {
      const r = host.getBoundingClientRect();
      rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    }
    const key = JSON.stringify(rect);
    if (key === lastSentRef.current) return;
    lastSentRef.current = key;
    window.api?.tabs.setDevToolsBounds(tabId, rect);
  };
  const reportRef = useRef(report);
  reportRef.current = report;
  useLayoutEffect(() => report());
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onChange = () => reportRef.current();
    const observer = new ResizeObserver(onChange);
    observer.observe(host);
    window.addEventListener("resize", onChange);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onChange);
    };
  }, []);

  useEffect(() => () => window.api?.tabs.setDevToolsBounds(tabId, null), [tabId]);

  return (
    <div className="devtools-panel" style={{ width, display: visible ? undefined : "none" }}>
      <div className="devtools-resizer" onMouseDown={(e) => { e.preventDefault(); onResizeStart(e.clientX); }} />
      <div className="devtools-header">
        <span className="devtools-title">
          <span className="material-symbols-outlined" aria-hidden="true">code</span>
          DevTools
        </span>
        <button type="button" className="devtools-close" onClick={onClose} title="Close DevTools (F12)" aria-label="Close DevTools">
          <span className="material-symbols-outlined">close</span>
        </button>
      </div>
      <div ref={hostRef} className="devtools-webview" />
    </div>
  );
}
