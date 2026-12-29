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
import { overlayDoc, type OverlayDoc } from "./overlayDocs";

type Margin = number | { top: number; right: number; bottom: number; left: number };
type Rect = { x: number; y: number; width: number; height: number };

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
  // The same document, for the imperative parts (its root's position is written directly).
  const targetRef = useRef<OverlayDoc | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const layoutKeyRef = useRef("");
  const shownRef = useRef<Rect | null>(null);
  const focusedRef = useRef(false);
  const measureRef = useRef(() => {});

  useLayoutEffect(() => {
    const doc = overlayDoc(slot);
    targetRef.current = doc;
    setTarget(doc);
  }, [slot]);

  // Window resizes move anchors.
  const [, setResizeTick] = useState(0);
  useEffect(() => {
    const onResize = () => setResizeTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // So do layout changes around the anchor that don't resize the window (the sidebar or the
  // DevTools panel opening narrows the page area the find bar sits in), whatever component
  // re-renders: watch the sizes of the elements the portal sits in.
  useEffect(() => {
    const marker = markerRef.current;
    if (!target || !marker) return;
    const observer = new ResizeObserver(() => setResizeTick((n) => n + 1));
    for (let el = marker.parentElement; el && !el.classList.contains("app-container"); el = el.parentElement) observer.observe(el);
    return () => observer.disconnect();
  }, [target]);

  measureRef.current = () => {
    const doc = targetRef.current;
    if (!doc || !contentRef.current) return;
    const { root, origin } = doc;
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
    doc.origin = { x: rect.x, y: rect.y };
    root.style.transform = `translate(${-rect.x}px, ${-rect.y}px)`;
    shownRef.current = rect;
    window.api?.overlay.set(slot, rect, focusable || autoFocus);
    if (autoFocus && !focusedRef.current) {
      focusedRef.current = true;
      window.api?.overlay.focus(slot);
    }
  };

  // After every render: pick up anchor moves, then fit the view to the content. (setLayout
  // only runs when the anchor actually moved, so this settles after one extra render.)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!target || !markerRef.current) return;
    const next = readLayout(markerRef.current);
    const key = JSON.stringify(next);
    if (key !== layoutKeyRef.current) {
      layoutKeyRef.current = key;
      setLayout(next);
      return;
    }
    const doc = targetRef.current;
    if (next && doc) {
      const { root } = doc;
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
