/**
 * The action executor: carries out page actions (click, type, fill, select, keypress,
 * navigate, scroll, wait) in the agent's tab. `execute` is the single execution point:
 * every action passes the approval gate there first (PLAN.md 1.2). State it needs from
 * the agent (its tab, the latest labels, Stop / Pause) is passed in explicitly.
 */
import { screen as electronScreen } from "electron";
import { getMainWindow } from "../windows";
import {
    armPageChangeWatch, confirmLabeledClick, fillLabeledElement, resolveLabeledElementPoint, selectLabeledOption,
    stopPageChangeWatch, waitForPageChange, type LabelMap, type ResolvedLabelPoint,
} from "./elementLabeler";
import { focusedOnTextField, pressKeyInBackground, scrollInBackground, typeInBackground } from "./backgroundInput";
import type { ApprovalGate } from "./approvalGate";
import type { ActiveSurface, AgentTabBridge } from "./surface";
import type {
    ActionCommand, ClickCommand, CloseTabCommand, FillCommand, KeypressCommand, NavigateCommand, ScrollCommand, SelectCommand, TypeCommand, WaitCommand,
} from "./tools";

// Action timing (PLAN.md 2.6). Tune against the benchmark (PLAN.md 2.10): time and success
// rate; too-short waits cause stale-page mistakes. The settle rule after every action lives
// in pageActivity.ts.
/**
 * Between the native mouseUp and the JS-fallback check (confirmLabeledClick). The check
 * replays the click from JS if the trusted one never reached the element, so calling it
 * before the renderer has dispatched a late native click would fire a JS click on top of
 * it (double action). The mouseDown already went out CLICK_HOLD_MS earlier, so the probe
 * usually saw the pointerdown by then; this is the margin for the rest. Don't drop it to 0.
 */
const CLICK_CONFIRM_DELAY_MS = 50;
/** How long a single native click holds the button down (some widgets ignore instant clicks). */
const CLICK_HOLD_MS = 80;
/** Button hold for each click of a double/triple click. */
const MULTI_CLICK_HOLD_MS = 40;
/** After typing or filling text, before the Enter that submits it (lets input / autocomplete handlers run). */
const ENTER_AFTER_TEXT_MS = 50;
/** Per-key typing (fields that aren't text inputs: games, canvas): a tiny yield between keys so none are dropped. */
const KEY_GAP_MS = 5;
/** The wait tool's cap, so one call can't stall a run. */
export const MAX_WAIT_SECONDS = 30;

export type ExecutorDeps = {
    tabs: AgentTabBridge;
    emit: (channel: string, payload?: unknown) => void;
    /** The approval gate; `check` runs before every action that isn't `internal`. */
    gate: Pick<ApprovalGate, "check">;
    getSurface: () => Promise<ActiveSurface | null>;
    /** Labels of the latest observation. */
    labels: () => LabelMap;
    /** Throws when the run was stopped or paused. */
    throwIfStopped: () => void;
    /** Sleeps, checking Stop / Pause every `stepMs`. */
    sleep: (ms: number, stepMs?: number) => Promise<void>;
};

/** `ran` is false when the approval gate held the action back; `result` then says why. */
export type ActionOutcome = { ran: boolean; result: string | undefined };

export type Executor = {
    /**
     * Runs one page action, after the approval gate (skipped for `internal` follow-up steps
     * of an already-approved action, e.g. the Enter after a fill). `result` is shown to the
     * model, for actions that have one.
     */
    execute(cmd: ActionCommand, internal?: boolean): Promise<ActionOutcome>;
    /** Where the last click landed (surface pixels); drawn on the next screenshot. */
    cursor(): { x: number; y: number } | null;
    resetCursor(): void;
};

async function snapToNearestClickablePoint(
    /**
    * Finds the most likely clickable target near (targetX, targetY) in the webview.
    *
    * The search prefers elements that are actually topmost under the pointer (via
    * `elementsFromPoint`) instead of only matching a static selector list. This makes
    * tiny controls such as popup close buttons more reliable, even when the clickable
    * semantics live on an ancestor or are expressed through cursor/ARIA heuristics.
    * Returns a point inside the resolved clickable target, or the original coords if
    * no better target is found within MAX_RADIUS CSS pixels.
    */

    wc: Electron.WebContents,
    targetX: number,
    targetY: number,
    maxRadius = 180
): Promise<{ x: number; y: number }> {
    const result = await wc.executeJavaScript(`
        (() => {
            const targetX = ${targetX};
            const targetY = ${targetY};
            const maxRadius = ${maxRadius};

            const CLICKABLE_TAGS = new Set([
                'a', 'button', 'input', 'select', 'textarea', 'summary',
                'label', 'option', 'details'
            ]);
            const INTERACTIVE_ROLES = new Set([
                'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
                'tab', 'checkbox', 'radio', 'option', 'switch'
            ]);
            const CLOSE_KEYWORDS = /(^|[^a-z])(close|dismiss|cancel|remove|delete|clear|exit|x)([^a-z]|$)/i;

            const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
            const roundPoint = (x, y) => ({ x: Math.round(x), y: Math.round(y) });
            const inViewport = (x, y) => x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;

            const getParentElement = (el) => {
                if (!el || !(el instanceof Element)) return null;
                if (el.parentElement) return el.parentElement;
                const root = el.getRootNode?.();
                if (root instanceof ShadowRoot && root.host instanceof Element) return root.host;
                return null;
            };

            const isVisible = (el) => {
                if (!el || !(el instanceof Element)) return false;
                let current = el;
                while (current) {
                    const style = window.getComputedStyle(current);
                    if (
                        style.display === 'none' ||
                        style.visibility === 'hidden' ||
                        style.pointerEvents === 'none' ||
                        style.opacity === '0'
                    ) {
                        return false;
                    }
                    current = getParentElement(current);
                }
                const rect = el.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return false;
                return rect.bottom > 0 && rect.right > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
            };

            const isDisabled = (el) => {
                if (!(el instanceof Element)) return false;
                return el.matches(':disabled,[aria-disabled="true"]');
            };

            const hasCloseLikeSemantics = (el) => {
                if (!(el instanceof Element)) return false;
                const text = [
                    el.getAttribute('aria-label'),
                    el.getAttribute('title'),
                    el.getAttribute('name'),
                    el.getAttribute('alt'),
                    el.getAttribute('data-testid'),
                    el.getAttribute('data-test'),
                    el.id,
                    typeof el.className === 'string' ? el.className : '',
                ].filter(Boolean).join(' ');
                return CLOSE_KEYWORDS.test(text);
            };

            const isClickableCandidate = (el) => {
                if (!el || !(el instanceof Element) || !isVisible(el) || isDisabled(el)) return false;

                const tag = el.tagName.toLowerCase();
                const role = (el.getAttribute('role') || '').toLowerCase();
                const type = (el.getAttribute('type') || '').toLowerCase();
                const tabIndex = el.getAttribute('tabindex');
                const style = window.getComputedStyle(el);

                if (tag === 'input' && type === 'hidden') return false;
                if (CLICKABLE_TAGS.has(tag)) return true;
                if (INTERACTIVE_ROLES.has(role)) return true;
                if (el.hasAttribute('href') || (tag === 'a' && !!el.getAttribute('href'))) return true;
                if (el.hasAttribute('onclick') || typeof el.onclick === 'function') return true;
                if (tabIndex !== null && tabIndex !== '-1') return true;
                if (el.getAttribute('contenteditable') === '' || el.getAttribute('contenteditable') === 'true') return true;
                if (style.cursor === 'pointer') return true;
                if (hasCloseLikeSemantics(el)) return true;

                return false;
            };

            const resolveClickableTarget = (startEl) => {
                let current = startEl;
                let hops = 0;
                while (current && hops < 8) {
                    if (isClickableCandidate(current)) return { el: current, hops };
                    current = getParentElement(current);
                    hops += 1;
                }
                return null;
            };

            const pointInsideRect = (rect, preferredX, preferredY) => {
                const minX = rect.width <= 2 ? (rect.left + rect.right) / 2 : rect.left + 1;
                const maxX = rect.width <= 2 ? (rect.left + rect.right) / 2 : rect.right - 1;
                const minY = rect.height <= 2 ? (rect.top + rect.bottom) / 2 : rect.top + 1;
                const maxY = rect.height <= 2 ? (rect.top + rect.bottom) / 2 : rect.bottom - 1;
                return roundPoint(clamp(preferredX, minX, maxX), clamp(preferredY, minY, maxY));
            };

            let best = null;
            let bestScore = Infinity;

            const considerPoint = (sampleX, sampleY, scanRadius) => {
                if (!inViewport(sampleX, sampleY)) return;

                const stack = document.elementsFromPoint(sampleX, sampleY);
                const seen = new Set();

                for (let stackIndex = 0; stackIndex < stack.length; stackIndex += 1) {
                    const resolved = resolveClickableTarget(stack[stackIndex]);
                    if (!resolved) continue;

                    const { el, hops } = resolved;
                    if (seen.has(el)) continue;
                    seen.add(el);

                    const rect = el.getBoundingClientRect();
                    const clickPoint = pointInsideRect(rect, sampleX, sampleY);
                    const distToTarget = Math.hypot(clickPoint.x - targetX, clickPoint.y - targetY);
                    if (distToTarget > maxRadius) continue;

                    const area = Math.max(1, rect.width * rect.height);
                    const score =
                        distToTarget * 100 +
                        scanRadius * 10 +
                        stackIndex * 6 +
                        hops * 3 +
                        Math.min(12, Math.log(area + 1));

                    if (score >= bestScore) continue;
                    bestScore = score;
                    best = clickPoint;

                    if (distToTarget === 0 && stackIndex === 0 && hops === 0) {
                        return true;
                    }
                }

                return false;
            };

            if (considerPoint(Math.round(targetX), Math.round(targetY), 0)) {
                return best;
            }

            for (let radius = 6; radius <= maxRadius; radius += 6) {
                const steps = Math.max(8, Math.ceil((Math.PI * 2 * radius) / 10));
                for (let step = 0; step < steps; step += 1) {
                    const angle = (step / steps) * Math.PI * 2;
                    const sampleX = Math.round(targetX + Math.cos(angle) * radius);
                    const sampleY = Math.round(targetY + Math.sin(angle) * radius);
                    if (considerPoint(sampleX, sampleY, radius)) {
                        return best;
                    }
                }
            }

            return best || roundPoint(targetX, targetY);
        })()
    `).catch(() => null);

    if (result && typeof result.x === "number" && typeof result.y === "number") {
        return { x: result.x, y: result.y };
    }
    return { x: targetX, y: targetY };
}

export function createExecutor(deps: ExecutorDeps): Executor {
    const { tabs, emit, gate, getSurface, labels, throwIfStopped, sleep } = deps;
    let cursor: { x: number; y: number } | null = null;

    async function fill(cmd: FillCommand): Promise<string | undefined> {
        // Straight through the DOM: no focus or native input needed, so it works in a background tab too.
        const result = await fillLabeledElement(labels(), cmd.label, cmd.text);
        if (cmd.pressEnter && !result.startsWith("failed")) {
            await sleep(ENTER_AFTER_TEXT_MS, 25);
            await execute({ type: "agent:keypress", key: "Enter" }, true);
            return `${result}; pressed Enter`;
        }
        return result;
    }

    async function select(cmd: SelectCommand): Promise<string | undefined> {
        return selectLabeledOption(labels(), cmd.label, cmd.option);
    }

    async function click(cmd: ClickCommand): Promise<string | undefined> {
        const currentLabels = labels();
        const webviewInfo = await getSurface();
        if (!webviewInfo) {
            console.error("Cannot click: no active interaction surface found");
            return;
        }
        const isRendererSurface = webviewInfo.kind === "renderer";
        let relX: number;
        let relY: number;
        let resolved: ResolvedLabelPoint | null = null;
        if (cmd.label !== undefined) {
            // Label clicks already target a hit-tested point inside the element; re-resolve
            // it in case the layout shifted since the screenshot, otherwise use the stored point.
            resolved = await resolveLabeledElementPoint(currentLabels, cmd.label);
            relX = resolved?.x ?? cmd.x;
            relY = resolved?.y ?? cmd.y;
        } else {
            const targetXInWc = isRendererSurface ? Math.round(webviewInfo.x + cmd.x) : cmd.x;
            const targetYInWc = isRendererSurface ? Math.round(webviewInfo.y + cmd.y) : cmd.y;
            const snappedPoint = await snapToNearestClickablePoint(webviewInfo.wc, targetXInWc, targetYInWc);
            relX = isRendererSurface ? Math.round(snappedPoint.x - webviewInfo.x) : snappedPoint.x;
            relY = isRendererSurface ? Math.round(snappedPoint.y - webviewInfo.y) : snappedPoint.y;
        }
        cursor = { x: relX, y: relY };
        const clickCount = cmd.clickCount;

        // Clicks the interactive element at (x, y) — page CSS pixels — from JavaScript: walks up to the
        // nearest <a>/<button>/interactive ancestor, which covers handlers delegated to a container.
        const jsClickAt = (x: number, y: number) => webviewInfo.wc.executeJavaScript(`
            (function() {
                const CLICKABLE_TAGS = new Set(['a','button','input','select','textarea','label']);
                let el = document.elementFromPoint(${x}, ${y});
                while (el && el !== document.documentElement && el !== document.body) {
                    const tag = el.tagName.toLowerCase();
                    const role = (el.getAttribute('role') || '').toLowerCase();
                    if (CLICKABLE_TAGS.has(tag) || el.hasAttribute('onclick') ||
                        role === 'button' || role === 'link' || role === 'menuitem' ||
                        role === 'tab' || role === 'option' || role === 'checkbox') {
                        el.click();
                        return;
                    }
                    el = el.parentElement;
                }
                // Nothing semantic found — click whatever is directly at the point.
                const leaf = document.elementFromPoint(${x}, ${y});
                if (leaf) leaf.click();
            })()
        `).catch(() => {});

        if (!webviewInfo.foreground) {
            // Background tab: native input can't reach it, so click from JavaScript. Never
            // focus it either — that would pull keyboard focus away from what the user is doing.
            if (cmd.label !== undefined) {
                for (let i = 0; i < clickCount; i++) {
                    if (i > 0) await resolveLabeledElementPoint(currentLabels, cmd.label); // re-arm the click probe
                    await confirmLabeledClick(currentLabels, cmd.label);
                }
            } else {
                const zoom = webviewInfo.wc.getZoomFactor() || 1;
                await jsClickAt(Math.round(relX / zoom), Math.round(relY / zoom));
            }
            return;
        }

        getMainWindow()?.focus();
        webviewInfo.wc.focus();

        // sendInputEvent on the TOP-LEVEL window's webContents expects PHYSICAL pixels,
        // not CSS/logical pixels, on Windows with display scaling > 100% (this is the
        // "renderer" surface case, e.g. clicking the new-tab page). Guest <webview>
        // WebContents, however, interpret sendInputEvent coordinates in the webview's own
        // (unzoomed) pixel space — scaling those by the display factor sends the native
        // event to the wrong on-screen pixel. Note that's only the guest page's CSS-pixel
        // space at zoom 100%.
        const toEventPoint = (rx: number, ry: number) => {
            const ex = isRendererSurface ? Math.round(webviewInfo.x + rx) : rx;
            const ey = isRendererSurface ? Math.round(webviewInfo.y + ry) : ry;
            if (!isRendererSurface) return { eventX: ex, eventY: ey, physX: ex, physY: ey };
            const winBounds = getMainWindow()?.getBounds();
            const display = winBounds
                ? electronScreen.getDisplayNearestPoint({ x: winBounds.x, y: winBounds.y })
                : electronScreen.getPrimaryDisplay();
            const sf = display.scaleFactor ?? 1;
            return { eventX: ex, eventY: ey, physX: Math.round(ex * sf), physY: Math.round(ey * sf) };
        };
        // Native input events — these are trusted (isTrusted=true) and work on
        // all sites including those that reject synthetic JS events.
        const nativeClick = async (px: number, py: number) => {
            webviewInfo.wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
            for (let i = 1; i <= clickCount; i++) {
                webviewInfo.wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: i });
                await sleep(clickCount === 1 ? CLICK_HOLD_MS : MULTI_CLICK_HOLD_MS, 20);
                webviewInfo.wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: i });
            }
        };
        const { eventX, eventY, physX, physY } = toEventPoint(relX, relY);

        if (cmd.label !== undefined) {
            // If the click doesn't visibly do anything, retry once dead centre — the
            // hit-tested point can land on an edge that looks like the control but isn't.
            const center = resolved && resolved.retryable &&
                Math.hypot(resolved.centerX - relX, resolved.centerY - relY) > 3
                ? { x: resolved.centerX, y: resolved.centerY } : null;
            let tabCountBefore = -1;
            let navigated = false;
            const onNavigate = () => { navigated = true; };
            if (center) {
                await armPageChangeWatch(currentLabels, cmd.label);
                tabCountBefore = (await tabs.listTabs().catch(() => [])).length;
                webviewInfo.wc.on('did-start-navigation', onNavigate);
            }
            try {
                await nativeClick(physX, physY);
                // Give the renderer time to dispatch the trusted click, then JS-click the
                // labelled element only if that click never reached it (see CLICK_CONFIRM_DELAY_MS:
                // checking too early would add a JS click on top of a late native one).
                await sleep(CLICK_CONFIRM_DELAY_MS, 25);
                const landed = await confirmLabeledClick(currentLabels, cmd.label);
                console.log(landed
                    ? `[Agent] Native click reached label ${cmd.label} at ${physX},${physY}.`
                    : `[Agent] Native click missed label ${cmd.label} at ${physX},${physY}; clicked it from JS instead.`);

                if (center) {
                    // Network-backed actions (add to cart) usually show a spinner or
                    // disable the button right away, so 1s is plenty to see *something*.
                    const changed = navigated || await waitForPageChange(currentLabels, cmd.label, 1000) || navigated;
                    const tabOpened = !changed && (await tabs.listTabs().catch(() => [])).length !== tabCountBefore;
                    if (!changed && !tabOpened) {
                        const c = toEventPoint(center.x, center.y);
                        console.log(`[Agent] Click on label ${cmd.label} changed nothing; retrying at its centre ${c.physX},${c.physY}.`);
                        await nativeClick(c.physX, c.physY);
                        relX = center.x;
                        relY = center.y;
                        cursor = { x: relX, y: relY };
                    }
                }
            } finally {
                if (center) {
                    webviewInfo.wc.removeListener('did-start-navigation', onNavigate);
                    await stopPageChangeWatch(currentLabels, cmd.label);
                }
            }
        } else {
            // JS fallback for React/SPA event-delegation cases where the handler lives on a
            // container rather than the leaf element. We do NOT send extra pointer/mouse
            // events here — duplicating them can cause double-actions.
            await jsClickAt(eventX, eventY);
        }

        emit("agent:cursor-flash", { x: Math.round(webviewInfo.x + relX), y: Math.round(webviewInfo.y + relY) });
    }

    async function type(cmd: TypeCommand): Promise<string | undefined> {
        const webviewInfo = await getSurface();
        if (!webviewInfo) return;
        if (!webviewInfo.foreground) {
            await typeInBackground(webviewInfo.wc, cmd.text, throwIfStopped);
            if (cmd.pressEnter) {
                await sleep(ENTER_AFTER_TEXT_MS, 25);
                await pressKeyInBackground(webviewInfo.wc, "Enter");
            }
            return;
        }
        // Ensure the webview has focus so keystrokes aren't silently dropped.
        getMainWindow()?.focus();
        webviewInfo.wc.focus();

        const KEY_CODE_MAP: Record<string, string> = {
            '\n': 'Return', '\r': 'Return', '\t': 'Tab', ' ': 'Space',
            '\b': 'Backspace',
        };
        const text = cmd.text;
        const hasControlChars = /[\n\r\t\b]/.test(text);
        if (text && !hasControlChars && await focusedOnTextField(webviewInfo.wc)) {
            // A text field (input, textarea, contenteditable): the whole string in one
            // insertText, which fires the `input` event React-controlled inputs and
            // autocomplete widgets listen to. Then one key release for widgets that
            // react to keyup instead.
            await webviewInfo.wc.insertText(text);
            const lastChar = [...text].pop() ?? "";
            webviewInfo.wc.sendInputEvent({ type: 'keyUp', keyCode: KEY_CODE_MAP[lastChar] ?? lastChar });
        } else {
            // Not a text field (a game or canvas listening for keys, e.g. Wordle), or text
            // with Enter/Tab in it: each character as keyDown → insertText → keyUp.
            // - keyDown/keyUp fire the keyboard events those sites listen to on
            //   document/window; insertText() alone is invisible to them.
            // - insertText() fires the native `input` event controlled inputs need.
            const shouldInsertText = (char: string) => !['\n', '\r', '\t', '\b'].includes(char);
            for (const char of text) {
                throwIfStopped();
                const keyCode = KEY_CODE_MAP[char] ?? char;
                webviewInfo.wc.sendInputEvent({ type: 'keyDown', keyCode });
                if (shouldInsertText(char)) await webviewInfo.wc.insertText(char);
                webviewInfo.wc.sendInputEvent({ type: 'keyUp', keyCode });
                // A tiny yield so rapid key events aren't dropped.
                await sleep(KEY_GAP_MS, KEY_GAP_MS);
            }
        }
        if (cmd.pressEnter) {
            // Let input handlers (autocomplete, validation) catch up before submitting.
            await sleep(ENTER_AFTER_TEXT_MS, 25);
            await execute({ type: "agent:keypress", key: "Enter" }, true);
        }
    }

    async function navigate(cmd: NavigateCommand): Promise<string | undefined> {
        if (cmd.newTab && cmd.url !== "back") {
            // If the URL is already open in a tab the agent may use, switch to it instead of opening a new one.
            const switched = await tabs.switchToTab(cmd.url);
            if (!switched) await tabs.openTab(cmd.url);
        } else {
            await tabs.navigate(cmd.url);
        }
        return undefined;
    }

    async function closeTab(cmd: CloseTabCommand): Promise<string | undefined> {
        return tabs.closeTab(cmd.tab);
    }

    async function scroll(cmd: ScrollCommand): Promise<string | undefined> {
        const webviewInfo = await getSurface();
        if (!webviewInfo) return;
        if (!webviewInfo.foreground) {
            // cmd.x/y/deltas are surface pixels in Electron's wheel convention (positive = up/left).
            const zoom = webviewInfo.wc.getZoomFactor() || 1;
            await scrollInBackground(webviewInfo.wc, cmd.x / zoom, cmd.y / zoom, -cmd.deltaX / zoom, -cmd.deltaY / zoom);
            return;
        }
        // Focus both the OS window and the webContents so scroll events are routed correctly.
        getMainWindow()?.focus();
        webviewInfo.wc.focus();
        // Move mouse to the scroll target first so the renderer picks the right element.
        // sendInputEvent needs physical pixels — scale by display factor.
        const scrollWinBounds = getMainWindow()?.getBounds();
        const scrollDisplay = scrollWinBounds
            ? electronScreen.getDisplayNearestPoint({ x: scrollWinBounds.x, y: scrollWinBounds.y })
            : electronScreen.getPrimaryDisplay();
        const scrollSf = scrollDisplay.scaleFactor ?? 1;
        const scrollX = webviewInfo.kind === "renderer" ? Math.round(webviewInfo.x + cmd.x) : cmd.x;
        const scrollY = webviewInfo.kind === "renderer" ? Math.round(webviewInfo.y + cmd.y) : cmd.y;
        const scrollPhysX = Math.round(scrollX * scrollSf);
        const scrollPhysY = Math.round(scrollY * scrollSf);
        webviewInfo.wc.sendInputEvent({ type: 'mouseMove', x: scrollPhysX, y: scrollPhysY, movementX: 0, movementY: 0 });
        // cmd.x/y are already webview-relative — no offset subtraction needed.
        webviewInfo.wc.sendInputEvent({ type: 'mouseWheel', x: scrollPhysX, y: scrollPhysY, deltaX: cmd.deltaX, deltaY: cmd.deltaY, canScroll: true });
        return undefined;
    }

    async function keypress(cmd: KeypressCommand): Promise<string | undefined> {
        const webviewInfo = await getSurface();
        if (!webviewInfo) return;
        if (!webviewInfo.foreground) {
            await pressKeyInBackground(webviewInfo.wc, cmd.key);
            console.log(`[Agent] Key pressed (background): ${cmd.key}`);
            return;
        }
        // Ensure the webview has focus so key events aren't silently dropped.
        getMainWindow()?.focus();
        webviewInfo.wc.focus();

        // Parse modifier+key combinations like "ctrl+a", "ctrl+shift+t", etc.
        type Modifier = NonNullable<Electron.KeyboardInputEvent["modifiers"]>[number];
        const MODIFIER_MAP: Record<string, Modifier> = {
            ctrl: 'control', control: 'control',
            shift: 'shift',
            alt: 'alt',
            meta: 'meta', cmd: 'meta', win: 'meta',
        };
        const parts = cmd.key.toLowerCase().split('+');
        const modifiers: Modifier[] = [];
        let keyCode = cmd.key; // fallback to raw value
        if (parts.length > 1) {
            const modParts = parts.slice(0, -1);
            modParts.forEach(p => {
                if (MODIFIER_MAP[p]) modifiers.push(MODIFIER_MAP[p]);
            });
            // Preserve original casing of the key character
            const originalParts = cmd.key.split('+');
            keyCode = originalParts[originalParts.length - 1];
        }

        const eventBase = modifiers.length > 0 ? { modifiers } : {};

        // Map well-known key names to their char equivalents so the `char` event
        // (which fires the DOM `keypress` event) contains the right character.
        // This is what React/framework handlers on sites like Amazon listen for.
        const KEY_TO_CHAR: Record<string, string> = {
            Return: '\r', Enter: '\r',
            Tab: '\t',
            Space: ' ', ' ': ' ',
            Backspace: '\b',
            Escape: '\x1b',
        };
        const charValue = KEY_TO_CHAR[keyCode] ?? (keyCode.length === 1 ? keyCode : null);

        webviewInfo.wc.sendInputEvent({ type: 'keyDown', keyCode, ...eventBase });
        // The `char` event is what actually fires the DOM `keypress` event.
        // Without it, React/jQuery handlers on many sites (e.g. Amazon search submit)
        // never receive the keystroke.
        if (charValue) {
            webviewInfo.wc.sendInputEvent({ type: 'char', keyCode: charValue, ...eventBase });
        }
        webviewInfo.wc.sendInputEvent({ type: 'keyUp',   keyCode, ...eventBase });
        console.log(`[Agent] Key pressed: ${cmd.key}${modifiers.length ? ` (modifiers: ${modifiers.join('+')})` : ''}`);
        return undefined;
    }

    async function wait(cmd: WaitCommand): Promise<string | undefined> {
        const asked = cmd.seconds;
        if (asked < 0) return `failed: \`seconds\` must be a number from 0 to ${MAX_WAIT_SECONDS}`;
        const seconds = Math.min(asked, MAX_WAIT_SECONDS);
        console.log(`[Agent] Waiting ${seconds}s...`);
        await sleep(seconds * 1000, 100);
        return seconds < asked
            ? `waited ${seconds}s (capped: one wait is at most ${MAX_WAIT_SECONDS}s; wait again if the page still needs time)`
            : `waited ${seconds}s`;
    }

    /** One handler per action command type; the compiler checks none is missing. */
    const handlers: { [T in ActionCommand["type"]]: (cmd: Extract<ActionCommand, { type: T }>) => Promise<string | undefined> } = {
        "agent:click": click,
        "agent:type": type,
        "agent:fill": fill,
        "agent:select": select,
        "agent:keypress": keypress,
        "agent:navigate": navigate,
        "agent:scroll": scroll,
        "agent:wait": wait,
        "agent:close_tab": closeTab,
    };

    async function execute(cmd: ActionCommand, internal = false): Promise<ActionOutcome> {
        throwIfStopped();
        if (!internal) {
            const blocked = await gate.check(cmd);
            if (blocked !== null) return { ran: false, result: blocked };
        }
        // `handlers[cmd.type]` takes exactly this command's type; TS can't correlate the two by itself.
        const handler = handlers[cmd.type] as (cmd: ActionCommand) => Promise<string | undefined>;
        return { ran: true, result: await handler(cmd) };
    }

    return {
        execute,
        cursor: () => cursor,
        resetCursor: () => { cursor = null; },
    };
}
