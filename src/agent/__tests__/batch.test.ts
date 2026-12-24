import { test } from "node:test";
import assert from "node:assert/strict";
import {
    PAGE_CHANGE_MIN_MUTATIONS, classifyCall, detectPageChange, isFailureResult, runBatch,
    type CallOutcome, type PageState,
} from "../batch";

/** A fake call: its tool name plus what running it gives (default: ran fine, page unchanged). */
type FakeCall = { tool: string; failed?: boolean; pageChange?: string };

async function batch(calls: FakeCall[]) {
    const ran: number[] = [];
    const result = await runBatch(calls, {
        classify: c => classifyCall(c.tool),
        name: c => c.tool,
        run: async (c, index): Promise<CallOutcome> => {
            ran.push(index);
            return { result: c.failed ? "failed: nope" : "ok", failed: c.failed === true, pageChange: c.pageChange ?? null };
        },
    });
    return { ...result, ran, statuses: result.entries.map(e => e.status) };
}

test("classifies tools: free, wait, end and page calls", () => {
    for (const tool of ["write_notes", "read_notes", "view"]) assert.equal(classifyCall(tool), "free", tool);
    for (const tool of ["wait", "read_page"]) assert.equal(classifyCall(tool), "wait", tool);
    for (const tool of ["final_answer", "warn"]) assert.equal(classifyCall(tool), "end", tool);
    for (const tool of ["click", "fill", "type", "navigate", "scroll", "keypress", "select_option", "request_takeover", "no_such_tool"]) {
        assert.equal(classifyCall(tool), "page", tool);
    }
    // A mistake with no tool name (no call, bad JSON) is a page call: it stops the batch.
    assert.equal(classifyCall(undefined), "page");
    // So is an end tool with unusable arguments (e.g. final_answer without an answer): reported, not the end.
    assert.equal(classifyCall("final_answer", false), "page");
    assert.equal(classifyCall("write_notes", false), "free");
});

test("all calls run, in order, when nothing fails or changes the page", async () => {
    const r = await batch([{ tool: "fill" }, { tool: "fill" }, { tool: "click" }]);
    assert.deepEqual(r.ran, [0, 1, 2]);
    assert.deepEqual(r.statuses, ["ran", "ran", "ran"]);
    assert.equal(r.failed, false);
    assert.equal(r.pageChange, null);
    assert.equal(r.end, null);
});

test("a failed call stops the batch; the rest are not run with the reason", async () => {
    const r = await batch([{ tool: "click", failed: true }, { tool: "fill" }, { tool: "wait" }]);
    assert.deepEqual(r.ran, [0]);
    assert.deepEqual(r.statuses, ["failed", "not_run", "not_run"]);
    assert.match(r.entries[1].result, /^not run: an earlier call in this reply \(click\) failed/);
    // wait is exempt from the page-change rule only, not from failures.
    assert.match(r.entries[2].result, /^not run: an earlier call/);
    assert.equal(r.failed, true);
});

test("a page change stops later page calls, with the change in the reason", async () => {
    const r = await batch([{ tool: "click", pageChange: "the URL changed to https://b.test/" }, { tool: "click" }, { tool: "fill" }]);
    assert.deepEqual(r.ran, [0]);
    assert.deepEqual(r.statuses, ["ran", "not_run", "not_run"]);
    assert.equal(r.entries[1].result, "not run: page changed (the URL changed to https://b.test/) — look at the new page and decide again");
    assert.equal(r.pageChange, "the URL changed to https://b.test/");
    assert.equal(r.failed, false);
});

test("wait, read_page, write_notes and view are exempt from the page-change stop", async () => {
    const r = await batch([
        { tool: "click", pageChange: "the page navigated" },
        { tool: "wait" }, { tool: "write_notes" }, { tool: "view" }, { tool: "read_page" }, { tool: "click" },
    ]);
    assert.deepEqual(r.ran, [0, 1, 2, 3, 4]);
    assert.deepEqual(r.statuses, ["ran", "ran", "ran", "ran", "ran", "not_run"]);
});

test("free calls (notes, view) run even after a failure, and never stop the batch themselves", async () => {
    const r = await batch([{ tool: "click", failed: true }, { tool: "write_notes" }, { tool: "view" }]);
    assert.deepEqual(r.ran, [0, 1, 2]);
    const r2 = await batch([{ tool: "write_notes", failed: true }, { tool: "click" }, { tool: "fill" }]);
    assert.deepEqual(r2.ran, [0, 1, 2]);
    assert.deepEqual(r2.statuses, ["failed", "ran", "ran"]);
    assert.equal(r2.failed, true);
});

test("a page change seen during a wait stops the page calls after it", async () => {
    const r = await batch([{ tool: "wait", pageChange: "the page content changed (40 changes)" }, { tool: "click" }]);
    assert.deepEqual(r.statuses, ["ran", "not_run"]);
});

test("final_answer alone, or after calls that ran fine without a page change, is honoured", async () => {
    const alone = await batch([{ tool: "final_answer" }]);
    assert.deepEqual(alone.end, { call: { tool: "final_answer" }, index: 0 });
    assert.deepEqual(alone.statuses, ["end"]);
    assert.deepEqual(alone.ran, []);

    const after = await batch([{ tool: "write_notes" }, { tool: "fill" }, { tool: "final_answer" }]);
    assert.equal(after.end?.index, 2);
});

test("final_answer / warn after a failure or a page change is not run", async () => {
    const failed = await batch([{ tool: "click", failed: true }, { tool: "final_answer" }]);
    assert.equal(failed.end, null);
    assert.equal(failed.statuses[1], "not_run");

    const changed = await batch([{ tool: "click", pageChange: "the page navigated" }, { tool: "wait" }, { tool: "warn" }]);
    assert.equal(changed.end, null);
    assert.deepEqual(changed.statuses, ["ran", "ran", "not_run"]);
    assert.match(changed.entries[2].result, /^not run: page changed \(the page navigated\) — check the new page before finishing$/);

    // Even a failed notepad edit (which doesn't stop actions) keeps the run from ending on it.
    const noteFailed = await batch([{ tool: "write_notes", failed: true }, { tool: "final_answer" }]);
    assert.equal(noteFailed.end, null);
    assert.match(noteFailed.entries[1].result, /^not run: an earlier call in this reply failed/);
});

test("calls after an honoured end call are not run, and only the first end call counts", async () => {
    const r = await batch([{ tool: "final_answer" }, { tool: "click" }, { tool: "write_notes" }, { tool: "warn" }]);
    assert.equal(r.end?.index, 0);
    assert.deepEqual(r.ran, []);
    assert.deepEqual(r.statuses, ["end", "not_run", "not_run", "not_run"]);
    assert.match(r.entries[1].result, /after final_answer, which ended the task/);
});

test("an approval-gate denial in the middle pauses the batch on that call", async () => {
    // E.g. fill address, click "Place order" (denied), click "Continue shopping".
    const r = await batch([{ tool: "fill" }, { tool: "click", failed: true }, { tool: "click" }]);
    assert.deepEqual(r.ran, [0, 1]);
    assert.deepEqual(r.statuses, ["ran", "failed", "not_run"]);
});

const state = (over: Partial<PageState> = {}): PageState => ({ tabId: "t1", wcId: 7, url: "https://a.test/", mutationCount: 100, navigations: 2, ...over });

test("detectPageChange: URL, tab, surface, navigation and big DOM changes count; small ones don't", () => {
    assert.equal(detectPageChange(state(), state()), null);
    assert.equal(detectPageChange(state(), state({ mutationCount: 100 + PAGE_CHANGE_MIN_MUTATIONS - 1 })), null);
    assert.match(detectPageChange(state(), state({ mutationCount: 100 + PAGE_CHANGE_MIN_MUTATIONS })) ?? "", /page content changed \(10 changes\)/);
    assert.equal(detectPageChange(state(), state({ url: "https://a.test/b" })), "the URL changed to https://a.test/b");
    assert.equal(detectPageChange(state(), state({ tabId: "t2" })), "you are in another tab now");
    assert.equal(detectPageChange(state(), state({ wcId: 8, mutationCount: 0, navigations: 0 })), "the page was replaced");
    // pushState / hash change on the same URL string is still a navigation.
    assert.equal(detectPageChange(state(), state({ navigations: 3 })), "the page navigated");
    // The threshold can be passed in.
    assert.equal(detectPageChange(state(), state({ mutationCount: 101 }), 1), "the page content changed (1 changes)");
});

test("isFailureResult reads failed / not run / denied results", () => {
    assert.equal(isFailureResult("failed: no element with label \"9\" on the current screen"), true);
    assert.equal(isFailureResult("not run: this action needs the user's approval"), true);
    assert.equal(isFailureResult("denied by the user: \"Click Place order\" was not run."), true);
    assert.equal(isFailureResult("focused: input[type=search]"), false);
    assert.equal(isFailureResult("field now contains \"failed\""), false);
    assert.equal(isFailureResult(undefined), false);
});

test("onEntry hears every entry in order, also when the batch is abandoned midway (Pause)", async () => {
    const heard: string[] = [];
    await assert.rejects(runBatch([{ tool: "fill" }, { tool: "click", pageChange: "the page navigated" }, { tool: "click" }, { tool: "write_notes" }, { tool: "wait" }], {
        classify: c => classifyCall(c.tool),
        name: c => c.tool,
        run: async (c: FakeCall, index) => {
            if (index === 4) throw new Error("paused");
            return { result: "ok", failed: false, pageChange: c.pageChange ?? null };
        },
        onEntry: e => heard.push(`${e.index}:${e.status}`),
    }), /paused/);
    assert.deepEqual(heard, ["0:ran", "1:ran", "2:not_run", "3:ran"]);
});
