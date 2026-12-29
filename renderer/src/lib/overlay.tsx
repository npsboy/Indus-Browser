/**
 * Popups over the web page (PLAN.md 3.1). Pages are views main stacks above this UI, so
 * anything that must show over a page (omnibox suggestions, menus, popovers, the find bar,
 * toasts, ...) renders into an overlay: a transparent view main keeps above the pages.
 *
 * Each overlay is an about:blank child window this document opens (window.open, named
 * indus-overlay-<slot>-<docId>), which main adopts into a view (TabManager.adoptOverlay).
 * The child shares this renderer process, so <OverlayPortal> simply portals React children
 * into its document: their state, handlers and events stay this app's. The child gets copies
 * of this document's stylesheets.
 *
 * Content is laid out in window coordinates: the portal rebuilds the element it is positioned
 * against (and that element's ancestors, as display:contents wrappers carrying their classes,
 * so CSS selectors and inherited styles match) at its on-screen position, then main sizes the
 * view tightly around what was rendered. A view eats every click on its area, transparent or
 * not, so keep it tight.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

type Margin = number | { top: number; right: number; bottom: number; left: number };
type Rect = { x: number; y: number; width: number; height: number };

type OverlayDoc = {
  win: Window;
  doc: Document;
  root: HTMLDivElement;
  /** Where the view is now (window coordinates); the root is shifted by it. */
  origin: { x: number; y: number };
};

const DOC_ID = Math.random().toString(36).slice(2, 10);
const docs = new Map<string, OverlayDoc>();

const BASE_CSS = `
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent !important; }
`;

function copyStyles(target: Document) {
  target.head.querySelectorAll("[data-overlay-copy]").forEach((node) => node.remove());
  document.head.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => {
    const copy = target.importNode(node, true) as HTMLElement;
    if (node instanceof HTMLLinkElement) (copy as HTMLLinkElement).href = node.href;
    copy.setAttribute("data-overlay-copy", "");
    target.head.appendChild(copy);
  });
}

// Keep the copies current (Vite swaps style tags on every edit in development).
let styleSyncScheduled = false;
let styleObserver: MutationObserver | null = null;
function watchStyles() {
  if (styleObserver) return;
  styleObserver = new MutationObserver(() => {
    if (styleSyncScheduled) return;
    styleSyncScheduled = true;
    requestAnimationFrame(() => {
      styleSyncScheduled = false;
      docs.forEach((entry) => {
        if (!entry.win.closed) copyStyles(entry.doc);
      });
    });
  });
  styleObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
}

function overlayDoc(slot: string): OverlayDoc | null {
  const existing = docs.get(slot);
  if (existing && !existing.win.closed) return existing;
  // Outside the app (no main to adopt the child) popups just render in place.
  if (!window.api?.overlay) return null;
  let win: Window | null = null;
  try {
    win = window.open("about:blank", `indus-overlay-${slot}-${DOC_ID}`);
  } catch {
    win = null;
  }
  if (!win) return null;
  const doc = win.document;
  const base = doc.createElement("style");
  base.textContent = BASE_CSS;
  doc.head.appendChild(base);
  copyStyles(doc);
  const root = doc.createElement("div");
  // A transform makes the root the containing block of position:fixed content too, so that
  // is laid out in window coordinates as well, not against the (small) overlay viewport.
  root.style.transform = "translate(0px, 0px)";
  doc.body.appendChild(root);
  win.addEventListener("scroll", () => win.scrollTo(0, 0));
  const entry: OverlayDoc = { win, doc, root, origin: { x: 0, y: 0 } };
  docs.set(slot, entry);
  watchStyles();
  return entry;
}

/** Whether keyboard focus is in this UI: its own document or one of its overlays. */
export function uiHasFocus(): boolean {
  if (document.hasFocus()) return true;
  for (const entry of docs.values()) {
    try {
      if (!entry.win.closed && entry.doc.hasFocus()) return true;
    } catch {
      // closing
    }
  }
  return false;
}

/**
 * Calls `onLeave` when keyboard focus leaves the UI (to a page, another app), not when it
 * only moves into one of the UI's overlays. Checked a moment after the window's blur, once
 * the overlay has it (or main has handed it back).
 */
export function useUiBlur(active: boolean, onLeave: () => void) {
  const onLeaveRef = useRef(onLeave);
  useLayoutEffect(() => {
    onLeaveRef.current = onLeave;
  });
  useEffect(() => {
    if (!active) return;
    let timer = 0;
    const onBlur = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!uiHasFocus()) onLeaveRef.current();
      }, 60);
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("blur", onBlur);
    };
  }, [active]);
}

/** Keyboard focus to `el`, an element of this UI (main moves window focus to its view first). */
export function focusUiElement(el: HTMLElement | null | undefined, options?: FocusOptions) {
  if (!el) return;
  const slot = [...docs.entries()].find(([, entry]) => entry.doc === el.ownerDocument)?.[0];
  if (slot) window.api?.overlay.focus(slot);
  else window.api?.overlay.focusUi();
  el.focus(options);
}

function isContainingBlock(el: Element) {
  const style = getComputedStyle(el);
  return style.position !== "static" || style.transform !== "none";
}

type Layout = {
  appClass: string;
  /** Ancestors between the app container and the anchor, outermost first. */
  outer: string[];
  /** The anchor: the element the content is positioned against. Null: the app container. */
  anchor: { className: string; rect: Rect } | null;
  /** Elements between the anchor and the portal's place, outermost first. */
  inner: string[];
  win: { width: number; height: number };
};

function readLayout(marker: HTMLElement): Layout | null {
  const parent = marker.parentElement;
  const app = marker.closest(".app-container");
  if (!parent || !app) return null;
  let anchor: Element = parent;
  const inner: string[] = [];
  while (anchor !== app && !isContainingBlock(anchor)) {
    inner.unshift(anchor.className);
    anchor = anchor.parentElement ?? app;
  }
  const outer: string[] = [];
  for (let el = anchor === app ? null : anchor.parentElement; el && el !== app; el = el.parentElement) outer.unshift(el.className);
  let anchorInfo: Layout["anchor"] = null;
  if (anchor !== app) {
    const r = anchor.getBoundingClientRect();
    anchorInfo = { className: anchor.className, rect: { x: r.left, y: r.top, width: r.width, height: r.height } };
  }
  return { appClass: app.className, outer, anchor: anchorInfo, inner, win: { width: window.innerWidth, height: window.innerHeight } };
}

function marginOf(margin: Margin) {
  return typeof margin === "number" ? { top: margin, right: margin, bottom: margin, left: margin } : margin;
}

const CONTENTS = { display: "contents" } as const;

function Wrap({ classes, children }: { classes: string[]; children: ReactNode }) {
  return <>{classes.reduceRight<ReactNode>((inside, className) => <div className={className} style={CONTENTS}>{inside}</div>, children)}</>;
}

type OverlayPortalProps = {
  /** One overlay per slot: two portals must not use the same slot at once. */
  slot: string;
  children: ReactNode;
  /** Extra room around the content (shadows, animations), in px. */
  margin?: Margin;
  /** Whether the overlay may keep keyboard focus (an input in it). Otherwise main hands focus back when it's clicked. */
  focusable?: boolean;
  /** Take keyboard focus when shown (a context menu's arrow keys). */
  autoFocus?: boolean;
  /** Re-dispatch mouse moves / releases in the overlay to this window (drag handlers listen there). */
  forwardMouse?: boolean;
};

/**
 * Renders `children` above the web pages, positioned as if they were rendered right here:
 * against the same containing block, with the same ancestors' classes.
 */
export function OverlayPortal({ slot, children, margin = 12, focusable = false, autoFocus = false, forwardMouse = false }: OverlayPortalProps) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<OverlayDoc | null | undefined>(undefined);
  const [layout, setLayout] = useState<Layout | null>(null);
  const layoutKeyRef = useRef("");
  const shownRef = useRef<Rect | null>(null);
  const focusedRef = useRef(false);
  const measureRef = useRef(() => {});

  useLayoutEffect(() => {
    setTarget(overlayDoc(slot));
  }, [slot]);

  // Window resizes move anchors.
  const [, setResizeTick] = useState(0);
  useEffect(() => {
    const onResize = () => setResizeTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  measureRef.current = () => {
    if (!target || !contentRef.current) return;
    const { root, origin } = target;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    contentRef.current.querySelectorAll("*").forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) return;
      left = Math.min(left, r.left + origin.x);
      top = Math.min(top, r.top + origin.y);
      right = Math.max(right, r.right + origin.x);
      bottom = Math.max(bottom, r.bottom + origin.y);
    });
    if (!Number.isFinite(left)) {
      if (shownRef.current) {
        shownRef.current = null;
        window.api?.overlay.set(slot, null);
      }
      return;
    }
    const m = marginOf(margin);
    const x = Math.max(0, Math.floor(left - m.left));
    const y = Math.max(0, Math.floor(top - m.top));
    const rect = {
      x,
      y,
      width: Math.max(1, Math.min(window.innerWidth, Math.ceil(right + m.right)) - x),
      height: Math.max(1, Math.min(window.innerHeight, Math.ceil(bottom + m.bottom)) - y),
    };
    const shown = shownRef.current;
    if (shown && shown.x === rect.x && shown.y === rect.y && shown.width === rect.width && shown.height === rect.height) return;
    target.origin = { x: rect.x, y: rect.y };
    root.style.transform = `translate(${-rect.x}px, ${-rect.y}px)`;
    shownRef.current = rect;
    window.api?.overlay.set(slot, rect, focusable || autoFocus);
    if (autoFocus && !focusedRef.current) {
      focusedRef.current = true;
      window.api?.overlay.focus(slot);
    }
  };

  // After every render: pick up anchor moves, then fit the view to the content.
  useLayoutEffect(() => {
    if (!target || !markerRef.current) return;
    const next = readLayout(markerRef.current);
    const key = JSON.stringify(next);
    if (key !== layoutKeyRef.current) {
      layoutKeyRef.current = key;
      setLayout(next);
      return;
    }
    if (next) {
      const { root } = target;
      root.className = `${next.appClass} overlay-root`;
      Object.assign(root.style, {
        // Fixed, so focusing an input in it (which scrolls its document) can't move it.
        position: "fixed",
        left: "0px",
        top: "0px",
        width: `${next.win.width}px`,
        height: `${next.win.height}px`,
        display: "block",
        background: "transparent",
        overflow: "visible",
        pointerEvents: "none",
      });
    }
    measureRef.current();
  });

  // Content that animates in is measured mid-animation: measure again as animations end.
  useEffect(() => {
    if (!target) return;
    const remeasure = () => measureRef.current();
    target.doc.addEventListener("animationend", remeasure, true);
    target.doc.addEventListener("transitionend", remeasure, true);
    return () => {
      target.doc.removeEventListener("animationend", remeasure, true);
      target.doc.removeEventListener("transitionend", remeasure, true);
    };
  }, [target]);

  useEffect(() => {
    if (!target || !forwardMouse) return;
    const forward = (e: MouseEvent) => {
      window.dispatchEvent(new MouseEvent(e.type, {
        clientX: e.clientX + target.origin.x,
        clientY: e.clientY + target.origin.y,
        screenX: e.screenX,
        screenY: e.screenY,
        button: e.button,
        buttons: e.buttons,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
      }));
    };
    target.doc.addEventListener("mousemove", forward);
    target.doc.addEventListener("mouseup", forward);
    return () => {
      target.doc.removeEventListener("mousemove", forward);
      target.doc.removeEventListener("mouseup", forward);
    };
  }, [target, forwardMouse]);

  // Content that changes size on its own (images loading, text wrapping).
  useEffect(() => {
    const content = contentRef.current;
    if (!target || !content) return;
    const observer = new ResizeObserver(() => measureRef.current());
    content.querySelectorAll("*").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  });

  // Hidden when unmounted.
  useEffect(() => {
    return () => {
      if (shownRef.current) window.api?.overlay.set(slot, null);
      shownRef.current = null;
      focusedRef.current = false;
    };
  }, [slot]);

  const marker = <span ref={markerRef} style={{ display: "none" }} />;
  if (target === undefined) return marker;
  // No overlay available: render in place.
  if (target === null) return <>{marker}{children}</>;
  if (!layout) return marker;

  const content = (
    <div ref={contentRef} style={{ display: "contents", pointerEvents: "auto" }}>
      <Wrap classes={layout.inner}>{children}</Wrap>
    </div>
  );
  const anchored = layout.anchor ? (
    <div
      className={layout.anchor.className}
      style={{
        position: "absolute",
        left: layout.anchor.rect.x,
        top: layout.anchor.rect.y,
        width: layout.anchor.rect.width,
        height: layout.anchor.rect.height,
        boxSizing: "border-box",
        margin: 0,
        background: "transparent",
        borderColor: "transparent",
        boxShadow: "none",
        outline: "none",
        overflow: "visible",
        transform: "none",
        animation: "none",
        pointerEvents: "none",
      }}
    >
      {content}
    </div>
  ) : content;

  return (
    <>
      {marker}
      {createPortal(<Wrap classes={layout.outer}>{anchored}</Wrap>, target.root)}
    </>
  );
}
