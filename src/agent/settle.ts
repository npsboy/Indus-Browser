/**
 * Pure decisions behind the agent's post-action waits (PLAN.md 2.6). No Electron
 * here, so they can be unit-tested; pageActivity.ts and agent.ts do the polling.
 */

export type SettleState = "wait" | "settled" | "cap";

export type SettleInput = {
    now: number;
    /** When the action finished. Quiet time is only counted from here on. */
    since: number;
    /** Last page change seen (DOM mutation or navigation event), or null if none yet. Same clock as `now`. */
    lastChangeAt: number | null;
    /** A main-frame load is in progress. */
    loading: boolean;
    /** How long the page must stay unchanged to count as settled. */
    quietMs: number;
    /** When the wait started. */
    startedAt: number;
    /** Give up waiting this long after `startedAt` (live pages never go quiet). */
    capMs: number;
};

/**
 * Settled = no change for `quietMs` (counted from the later of the action's end and the
 * last change) and no main-frame load in progress. Gives up at the cap.
 */
export function settleState(input: SettleInput): SettleState {
    const { now, since, lastChangeAt, loading, quietMs, startedAt, capMs } = input;
    const quietFrom = lastChangeAt === null ? since : Math.max(since, lastChangeAt);
    if (!loading && now - quietFrom >= quietMs) return "settled";
    if (now - startedAt >= capMs) return "cap";
    return "wait";
}

/**
 * Main-process time of a page's last change, from a frame's report: the report says
 * how long ago (by the frame's own clock) the last mutation was, so the two clocks
 * never have to agree. null when the frame has seen no mutation.
 */
export function changeTimeFromReport(receivedAt: number, msSinceLastChange: unknown): number | null {
    if (typeof msSinceLastChange !== "number" || !Number.isFinite(msSinceLastChange) || msSinceLastChange < 0) return null;
    return receivedAt - msSinceLastChange;
}

export type ScrollPollInput = {
    /** Scroll offset before the action. */
    before: number;
    /** The previous read after the action (null on the first read). */
    previous: number | null;
    current: number;
    /** Time since the action ended. */
    elapsedMs: number;
    /**
     * A scroll can take a frame or two to start, so "hasn't moved from `before`" only
     * counts as finished after this long (the page may simply not be scrollable).
     */
    noMoveGraceMs: number;
    capMs: number;
};

/** Scroll position polling: done when two reads in a row agree (and it moved, or the grace period passed). */
export function scrollPollState(input: ScrollPollInput): SettleState {
    const { before, previous, current, elapsedMs, noMoveGraceMs, capMs } = input;
    const still = previous !== null && Math.abs(current - previous) < 1;
    const moved = Math.abs(current - before) >= 1;
    if (still && (moved || elapsedMs >= noMoveGraceMs)) return "settled";
    if (elapsedMs >= capMs) return "cap";
    return "wait";
}
