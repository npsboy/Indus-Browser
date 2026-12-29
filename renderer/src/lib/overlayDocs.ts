/**
 * The overlay documents behind <OverlayPortal> (overlay.tsx): one about:blank child window
 * per slot, which main adopts into a transparent view above the pages. Plus the focus
 * helpers that have to know about them.
 */
import { useEffect, useLayoutEffect, useRef } from "react";

export type OverlayDoc = {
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

export function overlayDoc(slot: string): OverlayDoc | null {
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

