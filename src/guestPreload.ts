// Preload for every <webview> guest (attached in main.ts's will-attach-webview).
// Runs in an isolated world, so pages can't see or tamper with it.
import { contextBridge, ipcRenderer } from "electron";

// Global Privacy Control: the Sec-GPC header is added by main (privacy.ts);
// pages that check from script read navigator.globalPrivacyControl instead.
// Defined synchronously so it is in place before any page script runs.
// Top frame only: a blocking sendSync in every iframe (ad frames, embeds) stalls
// each frame's startup on a round trip to the busy main process.
try {
  const flags: { gpc: boolean } = window === window.top ? ipcRenderer.sendSync("shields:page-flags", location.href) : { gpc: false };
  if (flags?.gpc) {
    contextBridge.executeInMainWorld({
      func: () => {
        Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true, configurable: true });
      },
    });
  }
} catch {
  // Never let a privacy nicety break the page.
}

// The agent's element labeler (agent/elementLabeler.ts) needs to know which
// elements have click handlers attached from JS, and to see inside closed
// shadow roots — neither is discoverable after the fact. Record both, in the
// page's own world, before any page script runs. Proxies keep behaviour and
// the functions' native toString intact.
// The hooks are stored under Symbol.for(<random per-launch key>) rather than a named global
// (see agent/hooksKey.ts); main passes the key as a command-line switch.
const HOOKS_SWITCH = "--indus-agent-hooks-key=";
const hooksKey = (process.argv.find((arg) => arg.startsWith(HOOKS_SWITCH)) ?? "").slice(HOOKS_SWITCH.length);
try {
  if (!hooksKey) throw new Error("no agent hooks key");
  contextBridge.executeInMainWorld({
    args: [hooksKey],
    func: (key: string) => {
      const CLICK_EVENTS = new Set(["click", "dblclick", "auxclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"]);
      const listened = new WeakSet<Element>();
      const shadowRoots = new WeakMap<Element, ShadowRoot>();
      EventTarget.prototype.addEventListener = new Proxy(EventTarget.prototype.addEventListener, {
        apply(target, thisArg, args) {
          try {
            if (thisArg instanceof Element && CLICK_EVENTS.has(args[0])) listened.add(thisArg);
          } catch { /* never interfere with the page */ }
          return Reflect.apply(target, thisArg, args);
        },
      });
      Element.prototype.attachShadow = new Proxy(Element.prototype.attachShadow, {
        apply(target, thisArg, args) {
          const root = Reflect.apply(target, thisArg, args);
          try { shadowRoots.set(thisArg, root); } catch { /* ignore */ }
          return root;
        },
      });
      Object.defineProperty(window, Symbol.for(key), { value: { listened, shadowRoots }, enumerable: false });
    },
  });
} catch {
  // Labelling falls back to markup heuristics without these.
}

// Page-change observer for the agent's post-action waits (agent/pageActivity.ts,
// PLAN.md 2.6). Runs in this isolated world, in every frame; the DOM is shared, so
// it sees the page's mutations while the page can't see it. Always counting (cheap),
// so a change right after an action is never missed; it only talks to main while
// armed (main sends "agent:watch-changes" with a time-to-live before agent actions).
try {
  const REPORT_THROTTLE_MS = 50;
  let mutations = 0;
  let reported = 0;
  let lastChange = -1; // performance.now() of the last mutation, -1 = none yet
  let armedUntil = 0;
  let lastSent = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const report = () => {
    timer = null;
    const now = performance.now();
    if (now > armedUntil) return;
    lastSent = now;
    const deltaCount = mutations - reported;
    reported = mutations;
    try {
      ipcRenderer.send("agent:page-changes", {
        deltaCount,
        msSinceLastChange: lastChange < 0 ? null : Math.max(0, Math.round(now - lastChange)),
      });
    } catch { /* main is gone */ }
  };
  const schedule = () => {
    if (timer !== null || performance.now() > armedUntil) return;
    timer = setTimeout(report, Math.max(0, REPORT_THROTTLE_MS - (performance.now() - lastSent)));
  };

  // Observing the document (not documentElement, which may not exist yet at preload
  // time) with subtree also catches the root element being inserted.
  new MutationObserver((records) => {
    mutations += records.length;
    lastChange = performance.now();
    schedule();
  }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });

  ipcRenderer.on("agent:watch-changes", (_event, ttlMs: unknown) => {
    const ttl = typeof ttlMs === "number" && Number.isFinite(ttlMs) ? Math.min(Math.max(ttlMs, 0), 60_000) : 15_000;
    armedUntil = performance.now() + ttl;
    if (timer !== null) clearTimeout(timer);
    report(); // the backlog and how long ago the last change was, right away
  });
} catch {
  // Without it the agent's settle wait just sees navigation events.
}

// The preload also runs in subframes (for the hooks above); everything below
// is about the top-level page only.
if (window === window.top) {
  // While the host has this guest pinch-zoomed (a CSS scale on the <webview>),
  // two-finger / wheel scrolling pans the zoomed view instead of scrolling the
  // page. The host scrolls the page itself once the pan reaches an edge.
  let pinchZoomed = false;
  ipcRenderer.on("pinch:zoomed", (_event, zoomed: boolean) => {
    pinchZoomed = zoomed;
  });

  window.addEventListener(
    "wheel",
    (e) => {
      // ctrl+wheel is a pinch (or ctrl+scroll zoom) — leave it to zoom-changed.
      if (!pinchZoomed || e.ctrlKey) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
      // Positive = the direction content should move on screen.
      ipcRenderer.send("pinch:pan", -e.deltaX * unit, -e.deltaY * unit);
    },
    { capture: true, passive: false },
  );
}
