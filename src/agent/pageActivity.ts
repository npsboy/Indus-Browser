/**
 * Whether the agent's page is still changing (PLAN.md 2.6, and the "did the page
 * change" signal for 2.8's loop detection).
 *
 * Every guest frame runs a MutationObserver from its preload (guestPreload.ts), in
 * the preload's isolated world, so pages can't see or disturb it. It only counts
 * until main arms it; armed, it reports { deltaCount, msSinceLastChange } right away
 * and then at most every ~50 ms while mutations keep coming. Arming expires after
 * ARM_TTL_MS, so pages the agent stopped using go quiet again (the frame keeps
 * counting and reports the backlog the next time it is armed, so nothing is lost).
 * Main-frame navigations count as changes too.
 */
import { ipcMain } from "electron";
import { changeTimeFromReport, settleState, type SettleState } from "./settle";

// Tune against the benchmark (PLAN.md 2.10): too short and the agent acts on a stale page.
/** No change for this long (and no main-frame load) = the page has settled after an action. */
export const SETTLE_QUIET_MS = 150;
/** Stop waiting for a page that never goes quiet (live tickers, animations) after this long. */
export const SETTLE_CAP_MS = 3000;
/** How often waitForSettle re-checks; also how quickly Stop / Pause take effect while settling. */
const SETTLE_POLL_MS = 25;
/** How long one arm keeps a frame reporting. Re-armed before every action and while settling. */
const ARM_TTL_MS = 15_000;

export const WATCH_CHANNEL = "agent:watch-changes";
export const REPORT_CHANNEL = "agent:page-changes";

export type PageActivity = {
    /** DOM mutations seen across all frames since the page was first armed (MutationRecords). */
    mutationCount: number;
    /** Main-process time (Date.now()) of the last DOM mutation or navigation event, or null if none seen. */
    lastChangeAt: number | null;
    /** Main-frame navigations (including same-document ones: pushState, hash changes) since first armed. */
    navigations: number;
};

type State = PageActivity & { armedUntil: number };

const states = new Map<number, State>();
let listening = false;

function noteChange(state: State, at: number): void {
    if (state.lastChangeAt === null || at > state.lastChangeAt) state.lastChangeAt = at;
}

function ensureListener(): void {
    if (listening) return;
    listening = true;
    ipcMain.on(REPORT_CHANNEL, (event, report: unknown) => {
        const state = states.get(event.sender.id);
        if (!state || !report || typeof report !== "object") return;
        const { deltaCount, msSinceLastChange } = report as { deltaCount?: unknown; msSinceLastChange?: unknown };
        if (typeof deltaCount === "number" && Number.isFinite(deltaCount) && deltaCount > 0) {
            state.mutationCount += Math.round(deltaCount);
        }
        const at = changeTimeFromReport(Date.now(), msSinceLastChange);
        if (at !== null) noteChange(state, at);
    });
}

/** Tells every frame of `wc` to report (sent again for frames and documents created later while armed). */
function sendArm(wc: Electron.WebContents): void {
    if (wc.isDestroyed()) return;
    let frames: Electron.WebFrameMain[];
    try {
        frames = wc.mainFrame.framesInSubtree;
    } catch {
        return;
    }
    for (const frame of frames) {
        try {
            frame.send(WATCH_CHANNEL, ARM_TTL_MS);
        } catch {
            // A frame that is going away; the next arm reaches its replacement.
        }
    }
}

function stateFor(wc: Electron.WebContents): State {
    let state = states.get(wc.id);
    if (state) return state;
    state = { mutationCount: 0, lastChangeAt: null, navigations: 0, armedUntil: 0 };
    states.set(wc.id, state);
    const s = state;
    const navigated = () => { s.navigations++; noteChange(s, Date.now()); };
    // A new document starts unarmed: arm it as soon as it can listen.
    const rearm = () => { if (Date.now() < s.armedUntil) sendArm(wc); };
    wc.on("did-start-navigation", (details) => { if (details.isMainFrame) navigated(); });
    wc.on("did-navigate-in-page", (_event, _url, isMainFrame) => { if (isMainFrame) navigated(); });
    wc.on("did-stop-loading", () => noteChange(s, Date.now()));
    wc.on("dom-ready", rearm);
    wc.on("did-frame-finish-load", rearm);
    wc.once("destroyed", () => states.delete(wc.id));
    return state;
}

/** Starts (or refreshes) watching `wc` for changes. Cheap: call it before every action. */
export function armPageActivity(wc: Electron.WebContents): void {
    if (wc.isDestroyed()) return;
    ensureListener();
    const state = stateFor(wc);
    state.armedUntil = Date.now() + ARM_TTL_MS;
    sendArm(wc);
}

/**
 * What has been seen on `wc` so far. Compare two readings to tell whether the page
 * changed in between (counts only grow; lastChangeAt only moves forward).
 * All zero / null for a page that was never armed.
 */
export function pageActivity(wc: Electron.WebContents): PageActivity {
    const state = states.get(wc.id);
    return state
        ? { mutationCount: state.mutationCount, lastChangeAt: state.lastChangeAt, navigations: state.navigations }
        : { mutationCount: 0, lastChangeAt: null, navigations: 0 };
}

export type SettleOptions = {
    /** When the action finished (Date.now()). */
    since: number;
    quietMs?: number;
    capMs?: number;
    /** Called on every poll; throw from it to abandon the wait (the runtime's throwIfStopped). */
    check?: () => void;
};

/**
 * Waits until `wc` has had no DOM change or navigation for `quietMs` since `since`
 * and its main frame isn't loading, or until `capMs` has passed. A page that is
 * already still returns after about `quietMs`. Resolves "settled" or "cap"
 * ("settled" too if the page is gone).
 */
export async function waitForSettle(wc: Electron.WebContents, options: SettleOptions): Promise<Exclude<SettleState, "wait">> {
    const quietMs = options.quietMs ?? SETTLE_QUIET_MS;
    const capMs = options.capMs ?? SETTLE_CAP_MS;
    const startedAt = Date.now();
    armPageActivity(wc);
    while (true) {
        options.check?.();
        if (wc.isDestroyed()) return "settled";
        const state = settleState({
            now: Date.now(),
            since: options.since,
            lastChangeAt: states.get(wc.id)?.lastChangeAt ?? null,
            loading: wc.isLoadingMainFrame(),
            quietMs,
            startedAt,
            capMs,
        });
        if (state !== "wait") return state;
        await new Promise<void>(resolve => setTimeout(resolve, SETTLE_POLL_MS));
    }
}
