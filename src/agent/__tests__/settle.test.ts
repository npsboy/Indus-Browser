import { test } from "node:test";
import assert from "node:assert/strict";
import { changeTimeFromReport, scrollPollState, settleState, type SettleInput } from "../settle";

const base: SettleInput = { now: 0, since: 1000, lastChangeAt: null, loading: false, quietMs: 150, startedAt: 1000, capMs: 3000 };
const at = (over: Partial<SettleInput>) => settleState({ ...base, ...over });

test("a page that was already still settles quietMs after the action", () => {
    assert.equal(at({ now: 1100 }), "wait");
    assert.equal(at({ now: 1150 }), "settled");
    // A change from before the action doesn't extend the wait.
    assert.equal(at({ now: 1150, lastChangeAt: 400 }), "settled");
});

test("a change after the action restarts the quiet period", () => {
    assert.equal(at({ now: 1200, lastChangeAt: 1100 }), "wait");
    assert.equal(at({ now: 1249, lastChangeAt: 1100 }), "wait");
    assert.equal(at({ now: 1250, lastChangeAt: 1100 }), "settled");
});

test("a change right at the action's end is not missed", () => {
    assert.equal(at({ now: 1150, lastChangeAt: 1001 }), "wait");
    assert.equal(at({ now: 1151, lastChangeAt: 1001 }), "settled");
});

test("a main-frame load in progress keeps it waiting even when quiet", () => {
    assert.equal(at({ now: 2000, loading: true }), "wait");
    assert.equal(at({ now: 2000, loading: false }), "settled");
});

test("a page that never goes quiet hits the cap", () => {
    assert.equal(at({ now: 3999, lastChangeAt: 3990 }), "wait");
    assert.equal(at({ now: 4000, lastChangeAt: 3990 }), "cap");
    assert.equal(at({ now: 4000, loading: true }), "cap");
});

test("settled wins over the cap when both hold", () => {
    assert.equal(at({ now: 4000, lastChangeAt: 3000 }), "settled");
});

test("the cap counts from when the wait started, not from the action", () => {
    // The wait began 500 ms after the action (e.g. after a scroll poll).
    assert.equal(at({ now: 4200, startedAt: 1500, lastChangeAt: 4190 }), "wait");
    assert.equal(at({ now: 4500, startedAt: 1500, lastChangeAt: 4490 }), "cap");
    // Time already spent after the action counts as quiet time.
    assert.equal(at({ now: 1500, startedAt: 1500 }), "settled");
});

test("changeTimeFromReport converts a frame's 'ms ago' to main time", () => {
    assert.equal(changeTimeFromReport(5000, 120), 4880);
    assert.equal(changeTimeFromReport(5000, 0), 5000);
    assert.equal(changeTimeFromReport(5000, null), null);
    assert.equal(changeTimeFromReport(5000, -5), null);
    assert.equal(changeTimeFromReport(5000, Number.NaN), null);
    assert.equal(changeTimeFromReport(5000, "12"), null);
});

const scroll = (over: Partial<Parameters<typeof scrollPollState>[0]>) =>
    scrollPollState({ before: 0, previous: null, current: 0, elapsedMs: 0, noMoveGraceMs: 200, capMs: 1000, ...over });

test("scroll polling: settles on two equal reads after moving", () => {
    assert.equal(scroll({ previous: null, current: 300, elapsedMs: 0 }), "wait");
    assert.equal(scroll({ previous: 300, current: 600, elapsedMs: 50 }), "wait");
    assert.equal(scroll({ previous: 600, current: 600, elapsedMs: 100 }), "settled");
});

test("scroll polling: not moved yet only counts as done after the grace period", () => {
    assert.equal(scroll({ previous: 0, current: 0, elapsedMs: 50 }), "wait");
    assert.equal(scroll({ previous: 0, current: 0, elapsedMs: 199 }), "wait");
    assert.equal(scroll({ previous: 0, current: 0, elapsedMs: 200 }), "settled");
});

test("scroll polling: a scroll that keeps moving hits the cap", () => {
    assert.equal(scroll({ previous: 900, current: 950, elapsedMs: 999 }), "wait");
    assert.equal(scroll({ previous: 950, current: 1000, elapsedMs: 1000 }), "cap");
});

test("scroll polling: sub-pixel jitter counts as still", () => {
    assert.equal(scroll({ before: 0, previous: 400.2, current: 400.6, elapsedMs: 100 }), "settled");
});
