// Page-side sensitive-field scan (PLAN.md 1.2): finds what must be masked
// before a screenshot or a text snapshot of the page goes to a model, and says
// when masking can't be guaranteed (fail-closed flags).
//
// The scan is a self-contained function (`sensitiveScanInPage`) that is
// serialized with Function.prototype.toString and run in the page's main
// world through executeJavaScript, the same way the element labeler's scripts
// run. It must therefore reference nothing outside its own body: every list it
// needs (provider hosts, field-name patterns, ...) arrives in `opts` as JSON,
// and the shadow-root hooks arrive through a getter built from source text
// (`hooksAccessor`), so the 1.3 change (hooks under a Symbol, read through a
// preload-exposed getter) only has to change that one string.
//
// Two modes:
//   - "page": run in the TOP frame. Walks the document, open shadow roots,
//     closed shadow roots recorded by the guest preload's attachShadow hook,
//     and same-origin iframes (rects offset into top-frame viewport CSS px).
//     Returns sensitive field rects, page signals for the detector, title /
//     headings, and fail-closed flags.
//   - "labels": run in ANY frame. Looks at the frame's window.__indusAgentEls
//     (what the labeler's last extraction stored) and reports which of those
//     indices are, contain or label a sensitive field, so the text snapshot can
//     mask their values (see sensitiveLabelsFor).
//
// Fail-closed flags (the screenshot must be skipped, text snapshot only):
//   - "payment_frame":    a visible cross-origin iframe served by a known
//                         payment / sign-in provider (Stripe, Braintree, Adyen,
//                         PayPal, checkout.com, Recurly, Razorpay, ...).
//   - "sensitive_frame":  a visible cross-origin (or sandboxed) iframe whose
//                         name / title / id / URL suggests card or sign-in fields.
//   - "closed_shadow":    a visible custom element whose shadow root can't be
//                         inspected (closed, attached before the hook, or
//                         declarative) and that is a form control
//                         (formAssociated) or is named like a sensitive field;
//                         or, when the preload hooks are missing, any visible
//                         input-like custom element without an open root.
//   - "sensitive_canvas": a visible canvas named like a sensitive field, or one
//                         that has keyboard focus (text being typed into a
//                         canvas-drawn UI can't be located).
//   - "scan_truncated":   the page was too large to walk completely.
// The main-side decision (screenshotMasker.decideScreenshot) adds: page is
// sensitive (which covers "any cross-origin iframe / canvas on a sensitive
// page"), and scan failed or timed out.

import {
    AUTH_PROVIDER_HOSTS,
    AUTOCOMPLETE_KINDS,
    FIELD_KIND_PATTERNS,
    PAYMENT_PROVIDER_HOSTS,
    SENSITIVE_FRAME_HINT,
    type SensitiveFieldKind,
} from "./keywords";
import type { PageSignals } from "./sensitivePage";

export type CssRect = { x: number; y: number; w: number; h: number };

export type FailClosedFlag = "payment_frame" | "sensitive_frame" | "closed_shadow" | "sensitive_canvas" | "scan_truncated";

export type ScannedField = {
    kind: SensitiveFieldKind;
    /** Visible part, top-frame viewport CSS px. null when the field is not visible on screen. */
    rect: CssRect | null;
    /** The field holds a value (the value itself is never returned). */
    hasValue: boolean;
    /** Index in the owning frame's window.__indusAgentEls, or null (not labelled / in a subframe). */
    labeledIndex: number | null;
    /** 0 = top document; >0 = inside that many levels of same-origin iframes. */
    frameDepth: number;
    /** Short identifying hint (tag, type, name), never the value. */
    hint: string;
};

export type ScannedFrame = {
    rect: CssRect;
    host: string;
    provider: boolean;
    hinted: boolean;
};

export type SensitiveScanResult = {
    mode: "page";
    url: string;
    title: string;
    headings: string[];
    viewport: { w: number; h: number };
    hooksAvailable: boolean;
    fields: ScannedField[];
    signals: PageSignals;
    /** Visible cross-origin / sandboxed iframes. */
    crossOriginFrames: ScannedFrame[];
    /** Visible canvases. */
    canvases: number;
    /** Visible custom elements whose (closed) shadow root couldn't be inspected. */
    uninspectableHosts: number;
    failClosed: Array<{ flag: FailClosedFlag; detail: string }>;
    /** Elements walked. */
    nodes: number;
};

export type LabelScanResult = {
    mode: "labels";
    sensitive: Array<{ index: number; kind: SensitiveFieldKind }>;
};

export type ScanOptions = {
    mode: "page" | "labels";
    providerHosts: readonly string[];
    authHosts: readonly string[];
    fieldPatterns: ReadonlyArray<readonly [string, SensitiveFieldKind]>;
    autocompleteKinds: Readonly<Record<string, SensitiveFieldKind>>;
    frameHint: string;
    /** Stop walking after this many elements (then fail closed with scan_truncated). */
    maxNodes: number;
    /** How many heading texts to return. */
    maxHeadings: number;
};

type Hooks = { shadowRoots?: WeakMap<Element, ShadowRoot> } | null;

/**
 * The in-page scan. Serialized and run in the page: it must not reference any
 * identifier from outside its own body (no imports, no module constants).
 * Exported so tests can check that it stays self-contained.
 */
export function sensitiveScanInPage(opts: ScanOptions, getHooks: (w: Window) => Hooks): SensitiveScanResult | LabelScanResult {
    const fieldRes: Array<[RegExp, SensitiveFieldKind]> = opts.fieldPatterns.map(([src, kind]) => [new RegExp(src), kind]);
    const frameHintRe = new RegExp(opts.frameHint);

    const normalize = (text: string): string =>
        String(text || "")
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .toLowerCase()
            .replace(/[_\-.:/\\|]+/g, " ")
            .replace(/[^\p{L}\p{N}\s&]+/gu, " ")
            .replace(/\s+/g, " ")
            .trim();

    const hostMatches = (host: string, entry: string): boolean => {
        const h = host.toLowerCase();
        const e = entry.split("/")[0];
        return h === e || h.endsWith("." + e);
    };

    const hooksFor = (w: Window): Hooks => {
        try {
            return getHooks(w) || null;
        } catch {
            return null;
        }
    };

    const attr = (el: Element, name: string): string => el.getAttribute(name) || "";

    const isEditable = (el: Element): boolean => {
        const tag = el.tagName.toLowerCase();
        if (tag === "input") {
            const type = attr(el, "type").toLowerCase();
            return !["hidden", "submit", "button", "reset", "image", "checkbox", "radio", "file", "range", "color"].includes(type);
        }
        if (tag === "textarea" || tag === "select") return true;
        const he = el as HTMLElement;
        if (he.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
        const role = attr(el, "role").toLowerCase();
        return role === "textbox" || role === "spinbutton" || role === "searchbox";
    };

    const labelText = (el: Element): string => {
        const parts: string[] = [];
        const labels = (el as HTMLInputElement).labels;
        if (labels) for (let i = 0; i < labels.length && i < 3; i++) parts.push(labels[i].textContent || "");
        const ids = attr(el, "aria-labelledby").split(/\s+/).filter(Boolean);
        for (const id of ids.slice(0, 3)) {
            const n = el.ownerDocument.getElementById(id);
            if (n) parts.push(n.textContent || "");
        }
        return parts.join(" ").slice(0, 200);
    };

    /** Sensitive kind of an editable field, or null. Mirrors sensitiveAction.sensitiveFieldKind. */
    const fieldKind = (el: Element): SensitiveFieldKind | null => {
        if (el.tagName.toLowerCase() === "input" && attr(el, "type").toLowerCase() === "password") return "password";
        for (const token of attr(el, "autocomplete").toLowerCase().split(/\s+/)) {
            const k = opts.autocompleteKinds[token];
            if (k) return k;
        }
        const text = normalize([
            attr(el, "name"), attr(el, "id"), attr(el, "placeholder"), attr(el, "aria-label"),
            attr(el, "data-testid"), attr(el, "title"), labelText(el),
        ].join(" "));
        if (!text) return null;
        for (const [re, kind] of fieldRes) if (re.test(text)) return kind;
        return null;
    };

    const elementHint = (el: Element): string =>
        normalize([el.tagName, attr(el, "name"), attr(el, "id"), attr(el, "title"), attr(el, "aria-label"), attr(el, "data-testid"),
            typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className : ""].join(" "));

    const isRendered = (el: Element, win: Window): boolean => {
        const anyEl = el as Element & { checkVisibility?: (o?: object) => boolean };
        if (typeof anyEl.checkVisibility === "function") {
            if (!anyEl.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } else {
            const cs = win.getComputedStyle(el);
            if (cs.display === "none" || cs.visibility !== "visible" || parseFloat(cs.opacity) === 0) return false;
        }
        return true;
    };

    // ── Labels mode ─────────────────────────────────────────────────────────
    if (opts.mode === "labels") {
        const w = window as unknown as { __indusAgentEls?: Element[] };
        const stored = Array.isArray(w.__indusAgentEls) ? w.__indusAgentEls : [];
        const hooks = hooksFor(window);
        const rootOf = (el: Element): ShadowRoot | null => el.shadowRoot || (hooks && hooks.shadowRoots ? hooks.shadowRoots.get(el) || null : null);
        const sensitive: Array<{ index: number; kind: SensitiveFieldKind }> = [];
        for (let i = 0; i < stored.length; i++) {
            const el = stored[i];
            if (!el || !el.isConnected) continue;
            let kind: SensitiveFieldKind | null = isEditable(el) ? fieldKind(el) : null;
            // A <label> or wrapper the labeler stored instead of the field itself.
            const control = (el as HTMLLabelElement).control;
            if (!kind && control) kind = fieldKind(control);
            if (!kind) {
                const scopes: Array<Element | ShadowRoot> = [el];
                const r = rootOf(el);
                if (r) scopes.push(r);
                for (const scope of scopes) {
                    const inner = scope.querySelectorAll("input, textarea, select, [contenteditable], [role=textbox]");
                    for (let j = 0; j < inner.length && j < 10 && !kind; j++) if (isEditable(inner[j])) kind = fieldKind(inner[j]);
                    if (kind) break;
                }
            }
            if (kind) sensitive.push({ index: i, kind });
        }
        return { mode: "labels", sensitive };
    }

    // ── Page mode ───────────────────────────────────────────────────────────
    const topWin = window;
    const vw = topWin.innerWidth;
    const vh = topWin.innerHeight;
    const clipRect = (r: { left: number; top: number; right: number; bottom: number }, ox: number, oy: number,
        clip: { left: number; top: number; right: number; bottom: number }): CssRect | null => {
        const left = Math.max(r.left + ox, clip.left);
        const top = Math.max(r.top + oy, clip.top);
        const right = Math.min(r.right + ox, clip.right);
        const bottom = Math.min(r.bottom + oy, clip.bottom);
        if (right - left < 1 || bottom - top < 1) return null;
        return { x: left, y: top, w: right - left, h: bottom - top };
    };

    const result: SensitiveScanResult = {
        mode: "page",
        url: location.href,
        title: document.title || "",
        headings: [],
        viewport: { w: vw, h: vh },
        hooksAvailable: !!hooksFor(topWin),
        fields: [],
        signals: { passwordFields: 0, cardFields: 0, otpFields: 0, pinFields: 0, formFields: 0, providerFrames: 0 },
        crossOriginFrames: [],
        canvases: 0,
        uninspectableHosts: 0,
        failClosed: [],
        nodes: 0,
    };
    const fail = (flag: FailClosedFlag, detail: string) => {
        if (result.failClosed.length < 20) result.failClosed.push({ flag, detail: detail.slice(0, 160) });
    };

    // Labeler identity: element → index in this window's __indusAgentEls.
    const storedIndex = new Map<Element, number>();
    {
        const w = topWin as unknown as { __indusAgentEls?: Element[] };
        const stored = Array.isArray(w.__indusAgentEls) ? w.__indusAgentEls : [];
        stored.forEach((el, i) => { if (el) storedIndex.set(el, i); });
    }
    const labeledIndexOf = (el: Element, depth: number): number | null => {
        if (depth > 0) return null;
        const direct = storedIndex.get(el);
        if (direct !== undefined) return direct;
        const labels = (el as HTMLInputElement).labels;
        if (labels) for (let i = 0; i < labels.length; i++) {
            const li = storedIndex.get(labels[i]);
            if (li !== undefined) return li;
        }
        let p: Element | null = el.parentElement;
        for (let hops = 0; p && hops < 3; hops++, p = p.parentElement) {
            const pi = storedIndex.get(p);
            if (pi !== undefined) return pi;
        }
        return null;
    };

    type Job = { doc: Document; win: Window; ox: number; oy: number; depth: number; clip: { left: number; top: number; right: number; bottom: number } };
    const jobs: Job[] = [{ doc: document, win: topWin, ox: 0, oy: 0, depth: 0, clip: { left: 0, top: 0, right: vw, bottom: vh } }];
    let truncated = false;

    while (jobs.length && !truncated) {
        const job = jobs.shift() as Job;
        const hooks = hooksFor(job.win);
        const rootOf = (el: Element): ShadowRoot | null => el.shadowRoot || (hooks && hooks.shadowRoots ? hooks.shadowRoots.get(el) || null : null);
        const docEl = job.doc.documentElement;
        if (!docEl) continue;
        const stack: Element[] = [docEl];
        const activeEl = job.doc.activeElement;
        while (stack.length) {
            if (++result.nodes > opts.maxNodes) { truncated = true; break; }
            const el = stack.pop() as Element;
            const tag = el.tagName.toLowerCase();
            if (tag === "script" || tag === "style" || tag === "template" || tag === "noscript" || tag === "head") continue;
            const root = rootOf(el);
            if (root) for (let i = root.children.length - 1; i >= 0; i--) stack.push(root.children[i]);
            for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);

            if (tag === "iframe" || tag === "frame") {
                const f = el as HTMLIFrameElement;
                const r = f.getBoundingClientRect();
                const vis = r.width >= 20 && r.height >= 12 && isRendered(el, job.win) ? clipRect(r, job.ox, job.oy, job.clip) : null;
                let childDoc: Document | null = null;
                try { childDoc = f.contentDocument; } catch { childDoc = null; }
                if (childDoc && f.contentWindow) {
                    if (!vis) continue;
                    const cs = job.win.getComputedStyle(f);
                    const ox = job.ox + r.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0);
                    const oy = job.oy + r.top + f.clientTop + (parseFloat(cs.paddingTop) || 0);
                    jobs.push({ doc: childDoc, win: f.contentWindow, ox, oy, depth: job.depth + 1, clip: { left: vis.x, top: vis.y, right: vis.x + vis.w, bottom: vis.y + vis.h } });
                    continue;
                }
                if (!vis) continue;
                let host = "";
                let path = "";
                try {
                    const u = new URL(f.src || attr(f, "src") || "about:blank", job.doc.baseURI);
                    host = u.hostname;
                    path = u.pathname;
                } catch { /* opaque */ }
                const provider = !!host && (opts.providerHosts.some(e => hostMatches(host, e)) || opts.authHosts.some(e => hostMatches(host, e)));
                const hinted = frameHintRe.test(normalize([attr(f, "name"), attr(f, "title"), attr(f, "id"), attr(f, "aria-label"), path].join(" ")));
                result.crossOriginFrames.push({ rect: vis, host, provider, hinted });
                if (provider) { result.signals.providerFrames++; fail("payment_frame", `cross-origin frame from ${host}`); }
                else if (hinted) fail("sensitive_frame", `cross-origin frame "${attr(f, "title") || attr(f, "name") || host || "sandboxed"}"`);
                continue;
            }

            if (tag === "canvas") {
                const r = el.getBoundingClientRect();
                if (r.width < 40 || r.height < 16 || !isRendered(el, job.win) || !clipRect(r, job.ox, job.oy, job.clip)) continue;
                result.canvases++;
                const hinted = fieldRes.some(([re]) => re.test(elementHint(el)));
                if (hinted) fail("sensitive_canvas", `canvas "${elementHint(el).slice(0, 60)}"`);
                else if (activeEl === el) fail("sensitive_canvas", "a canvas has keyboard focus");
                continue;
            }

            if (isEditable(el)) {
                const kind = fieldKind(el);
                const visible = isRendered(el, job.win);
                const r = el.getBoundingClientRect();
                const rect = visible && r.width > 0 && r.height > 0 ? clipRect(r, job.ox, job.oy, job.clip) : null;
                if (rect) result.signals.formFields++;
                if (kind) {
                    const value = (el as HTMLInputElement).value;
                    const hasValue = typeof value === "string" ? value.length > 0 : ((el.textContent || "").trim().length > 0);
                    result.fields.push({
                        kind,
                        rect,
                        hasValue,
                        labeledIndex: labeledIndexOf(el, job.depth),
                        frameDepth: job.depth,
                        hint: (tag + (attr(el, "type") ? "[type=" + attr(el, "type") + "]" : "") + " " + (attr(el, "name") || attr(el, "id") || attr(el, "autocomplete"))).trim().slice(0, 80),
                    });
                    if (rect) {
                        if (kind === "password") result.signals.passwordFields++;
                        else if (kind === "card_number" || kind === "card_cvc" || kind === "card_expiry") result.signals.cardFields++;
                        else if (kind === "otp") result.signals.otpFields++;
                        else if (kind === "pin") result.signals.pinFields++;
                    }
                }
            }

            // A custom element whose shadow root we can't see into.
            if (tag.includes("-") && !root && el.children.length === 0) {
                const r = el.getBoundingClientRect();
                if (r.width >= 16 && r.height >= 10 && isRendered(el, job.win) && clipRect(r, job.ox, job.oy, job.clip)) {
                    result.uninspectableHosts++;
                    let formAssociated = false;
                    try {
                        const ctor = job.win.customElements && job.win.customElements.get(tag) as (CustomElementConstructor & { formAssociated?: boolean }) | undefined;
                        formAssociated = !!(ctor && ctor.formAssociated);
                    } catch { /* ignore */ }
                    const hint = elementHint(el);
                    const sensitiveName = fieldRes.some(([re]) => re.test(hint)) || frameHintRe.test(hint);
                    const inputLike = formAssociated || ["textbox", "spinbutton", "searchbox", "combobox"].includes(attr(el, "role").toLowerCase()) ||
                        Number(attr(el, "tabindex") || "-1") >= 0;
                    if (formAssociated || sensitiveName) fail("closed_shadow", `<${tag}> ${formAssociated ? "form control" : "named like a sensitive field"} with a closed shadow root`);
                    else if (!hooks && inputLike) fail("closed_shadow", `<${tag}> input-like element; shadow hooks unavailable`);
                }
            }
        }
    }
    if (truncated) fail("scan_truncated", `stopped after ${opts.maxNodes} elements`);

    // Headings for the detector (top document only).
    try {
        const hs = document.querySelectorAll("h1, h2, h3, [role=heading], legend");
        for (let i = 0; i < hs.length && result.headings.length < opts.maxHeadings; i++) {
            const h = hs[i];
            if (!isRendered(h, topWin)) continue;
            const t = (h.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
            if (t) result.headings.push(t);
        }
    } catch { /* ignore */ }
    return result;
}

/** Default hooks accessor: the preload's named global (until 1.3 moves it under a Symbol). */
export const DEFAULT_HOOKS_ACCESSOR = "(w) => w.__indusAgentHooks";

export type BuildScanOptions = {
    mode?: "page" | "labels";
    /**
     * JS source of a function `(win) => hooks | null`, evaluated in the page.
     * Change this when the hooks move under a Symbol (PLAN.md 1.3).
     */
    hooksAccessor?: string;
    maxNodes?: number;
    maxHeadings?: number;
};

/** Builds the script string to pass to executeJavaScript (WebFrameMain or WebContents). */
export function buildSensitiveScanScript(options: BuildScanOptions = {}): string {
    const opts: ScanOptions = {
        mode: options.mode ?? "page",
        providerHosts: PAYMENT_PROVIDER_HOSTS,
        authHosts: AUTH_PROVIDER_HOSTS,
        fieldPatterns: FIELD_KIND_PATTERNS,
        autocompleteKinds: AUTOCOMPLETE_KINDS,
        frameHint: SENSITIVE_FRAME_HINT,
        maxNodes: options.maxNodes ?? 40000,
        maxHeadings: options.maxHeadings ?? 8,
    };
    const accessor = options.hooksAccessor ?? DEFAULT_HOOKS_ACCESSOR;
    return `(() => {
        const getHooks = (${accessor});
        try {
            return (${sensitiveScanInPage.toString()})(${JSON.stringify(opts)}, getHooks);
        } catch (e) {
            return { mode: "error", error: String(e && e.message || e) };
        }
    })()`;
}

/** Anything with executeJavaScript: Electron's WebFrameMain or WebContents. */
export type ScriptTarget = { executeJavaScript(code: string, userGesture?: boolean): Promise<unknown> };

const DEFAULT_TIMEOUT_MS = 4000;

async function runWithTimeout<T>(target: ScriptTarget, code: string, timeoutMs: number): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
        return (await Promise.race([target.executeJavaScript(code) as Promise<T>, timeout])) ?? null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Runs the page-mode scan in a top frame (pass `wc.mainFrame`). Returns null if
 * the scan failed, timed out or returned garbage: callers must then treat the
 * page as unmaskable (decideScreenshot does).
 */
export async function scanPageForSensitiveData(frame: ScriptTarget, options: Omit<BuildScanOptions, "mode"> & { timeoutMs?: number } = {}): Promise<SensitiveScanResult | null> {
    const r = await runWithTimeout<SensitiveScanResult>(frame, buildSensitiveScanScript({ ...options, mode: "page" }), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!r || r.mode !== "page" || !Array.isArray(r.fields) || !Array.isArray(r.failClosed) || !r.signals) return null;
    return r;
}

/** Minimal shape of the labeler's LabelMap entries this needs (frame + index). */
export type LabelLocation = { frame: ScriptTarget; index: number };

/**
 * For the labeler's latest extraction (its LabelMap), which labels are
 * sensitive fields, and of what kind. Runs the labels-mode scan once per frame.
 * A frame whose scan fails is skipped (its descriptions still get the
 * description-based masking in maskElementDescription).
 */
export async function sensitiveLabelsFor(labels: ReadonlyMap<string, LabelLocation>, options: Omit<BuildScanOptions, "mode"> & { timeoutMs?: number } = {}): Promise<Map<string, SensitiveFieldKind>> {
    const byFrame = new Map<ScriptTarget, Array<[string, number]>>();
    for (const [label, loc] of labels) {
        const list = byFrame.get(loc.frame) ?? [];
        list.push([label, loc.index]);
        byFrame.set(loc.frame, list);
    }
    const out = new Map<string, SensitiveFieldKind>();
    const script = buildSensitiveScanScript({ ...options, mode: "labels" });
    await Promise.all([...byFrame].map(async ([frame, entries]) => {
        const r = await runWithTimeout<LabelScanResult>(frame, script, options.timeoutMs ?? 1500);
        if (!r || r.mode !== "labels" || !Array.isArray(r.sensitive)) return;
        const kinds = new Map(r.sensitive.map(s => [s.index, s.kind] as const));
        for (const [label, index] of entries) {
            const kind = kinds.get(index);
            if (kind) out.set(label, kind);
        }
    }));
    return out;
}
