import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useUiBlur } from "../lib/overlayDocs";

/**
 * Closes a popover on an outside press or when keyboard focus leaves the UI. Clicks into a
 * page view never reach this document, but they do take focus from it. (The popover itself
 * renders in an overlay, so presses inside it don't reach this document either.)
 */
export function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onCloseRef.current();
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => document.removeEventListener("mousedown", onPointerDown, true);
  }, [open, ref]);
  useUiBlur(open, () => onCloseRef.current());
}
