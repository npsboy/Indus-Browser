/**
 * Several tool calls in one model turn (PLAN.md 2.5, with the 2.6 exemptions). Pure
 * rules, no Electron here, so they can be unit-tested; agent.ts supplies the code that
 * runs each call and measures the page.
 *
 * Calls run in order. The batch STOPS after:
 * - a failed call (a model mistake, a label that isn't on screen, an action the approval
 *   gate held back or the user denied, an action whose result starts with "failed"), or
 * - a page change: the URL changed, the agent is in another tab now (e.g. a click opened
 *   one), the main frame navigated (including pushState / hash changes), or the DOM changed
 *   by at least PAGE_CHANGE_MIN_MUTATIONS mutation records. The labels and the page the
 *   model planned against are stale then.
 * Calls after a stop aren't run; each is reported back as "not run: <why>" so the model
 * replans from the new page.
 *
 * Exemptions (they don't use labels, so a stale page doesn't matter to them):
 * - "free" calls (write_notes, read_notes, view) never touch the page: they always run,
 *   even after a failure or a page change, and never stop the batch themselves.
 * - "wait" calls (wait, read_page) run after a page change (a click that navigates, then
 *   a wait, still waits), but not after a failure.
 * End calls (final_answer, warn) are honoured only when every earlier call ran fine and
 * the page didn't change; otherwise they are "not run" too. Calls after an honoured end
 * call are not run (the run is over).
 */

/** How a call is treated in a batch; see the file comment. */
export type CallClass = "page" | "wait" | "free" | "end";

/** Notepad and view: no page access at all. */
const FREE_TOOLS = new Set(["write_notes", "read_notes", "view"]);
/** Don't use labels, so they still make sense after the page changed. */
const WAIT_TOOLS = new Set(["wait", "read_page"]);
const END_TOOLS = new Set(["final_answer", "warn"]);

/**
 * By tool name, so unknown tools and calls with invalid arguments are classed too (unknown
 * ones as "page"). `usable` false (the call is a mistake): an end tool is then a "page" call,
 * a mistake reported back that stops the batch, not the end of the task.
 */
export function classifyCall(toolName: string | undefined, usable = true): CallClass {
    if (!toolName) return "page";
    if (END_TOOLS.has(toolName)) return usable ? "end" : "page";
    if (FREE_TOOLS.has(toolName)) return "free";
    if (WAIT_TOOLS.has(toolName)) return "wait";
    return "page";
}

/**
 * DOM mutation records (attributes, child lists and text, from the guest preload's observer)
 * during one action, from which the page counts as changed. A subtree inserted at once is a
 * single record, so this is deliberately low: ticking a checkbox or filling a field makes a
 * few records, a dialog or a re-rendered list makes more. Too low only costs extra turns (the
 * model replans after each action, as before batching); too high lets later calls act on a
 * page that changed under them. Tune against the benchmark (PLAN.md 2.10).
 */
export const PAGE_CHANGE_MIN_MUTATIONS = 10;

/** What agent.ts reads before and after each call to tell whether the page changed. */
export type PageState = {
    /** The agent's tab (null if unknown). */
    tabId: string | null;
    /** WebContents id of the agent's surface (null if there is none). */
    wcId: number | null;
    url: string | null;
    /** pageActivity(): counts only grow for one WebContents. */
    mutationCount: number;
    navigations: number;
};

/** Why the page counts as changed between two readings, or null if it didn't (significantly). */
export function detectPageChange(before: PageState, after: PageState, minMutations = PAGE_CHANGE_MIN_MUTATIONS): string | null {
    if (before.tabId !== after.tabId) return "you are in another tab now";
    if (before.url !== after.url) return `the URL changed to ${after.url ?? "(none)"}`;
    if (before.wcId !== after.wcId) return "the page was replaced";
    // Counters of a different WebContents can't be compared; covered by the wcId check above.
    if (after.navigations > before.navigations) return "the page navigated";
    const mutations = after.mutationCount - before.mutationCount;
    if (mutations >= minMutations) return `the page content changed (${mutations} changes)`;
    return null;
}

/** What running one call gave. */
export type CallOutcome = {
    /** Shown to the model as the call's result. */
    result: string;
    /** The call failed, was held back or denied: the batch stops after it (unless it is "free"). */
    failed: boolean;
    /** Why the page changed during the call, or null. */
    pageChange: string | null;
};

/** A result text that reports a failure ("failed: …", "not run: …", "denied by the user: …"). */
export function isFailureResult(result: string | undefined): boolean {
    return result !== undefined && /^(failed|not run|denied)\b/i.test(result.trim());
}

export type BatchEntry<C> = {
    call: C;
    index: number;
    /** ran: carried out; failed: carried out (or tried) and failed; not_run: skipped; end: the honoured end call (not run here). */
    status: "ran" | "failed" | "not_run" | "end";
    /** Empty for the end call. */
    result: string;
};

export type BatchResult<C> = {
    /** One per call, in order. */
    entries: BatchEntry<C>[];
    /** The end call to honour, if any. */
    end: { call: C; index: number } | null;
    /** Some call failed. */
    failed: boolean;
    /** Why the page changed, if it did. */
    pageChange: string | null;
};

export type BatchOptions<C> = {
    classify(call: C): CallClass;
    /** Short name of a call for "not run" texts. */
    name(call: C): string;
    /** Runs one call (never an end call). Throwing (Stop / Pause) abandons the batch. */
    run(call: C, index: number): Promise<CallOutcome>;
    /** Told about each entry as soon as it is decided, in order (so a batch abandoned midway still has its entries recorded). */
    onEntry?(entry: BatchEntry<C>): void;
};

/** Runs `calls` in order under the batch rules (see the file comment). */
export async function runBatch<C>(calls: readonly C[], options: BatchOptions<C>): Promise<BatchResult<C>> {
    const entries: BatchEntry<C>[] = [];
    const add = (entry: BatchEntry<C>) => { entries.push(entry); options.onEntry?.(entry); };
    let failedCall: string | null = null;
    let pageChange: string | null = null;
    let end: { call: C; index: number } | null = null;

    for (let index = 0; index < calls.length; index++) {
        const call = calls[index];
        const cls = options.classify(call);
        const skip = skipReason(cls, { failedCall, pageChange, endedBy: end ? options.name(end.call) : null });
        if (skip !== null) {
            add({ call, index, status: "not_run", result: skip });
            continue;
        }
        if (cls === "end") {
            end = { call, index };
            add({ call, index, status: "end", result: "" });
            continue;
        }
        const outcome = await options.run(call, index);
        add({ call, index, status: outcome.failed ? "failed" : "ran", result: outcome.result });
        if (outcome.failed) {
            if (cls !== "free") {
                if (!failedCall) failedCall = options.name(call);
            } else if (failedCall === null) {
                // A free call that failed (e.g. a notepad edit whose text wasn't found) doesn't stop
                // the batch, but an end call after it isn't honoured: the model may have relied on it.
                failedCall = "";
            }
        }
        if (outcome.pageChange && pageChange === null) pageChange = outcome.pageChange;
    }
    return { entries, end, failed: failedCall !== null, pageChange };
}

type BatchStopState = {
    /** Name of the first failed call ("" for a failed free call, which stops only end calls). */
    failedCall: string | null;
    pageChange: string | null;
    /** Name of the end call already honoured. */
    endedBy: string | null;
};

/** Why a call of class `cls` is not run in the current state, or null to run it. */
export function skipReason(cls: CallClass, state: BatchStopState): string | null {
    if (state.endedBy !== null) return `not run: it came after ${state.endedBy}, which ended the task`;
    const failure = state.failedCall
        ? `not run: an earlier call in this reply (${state.failedCall}) failed — look at the page and decide again`
        : null;
    const changed = state.pageChange
        ? `not run: page changed (${state.pageChange}) — look at the new page and decide again`
        : null;
    switch (cls) {
        case "free":
            return null;
        case "wait":
            return failure;
        case "page":
            return failure ?? changed;
        case "end":
            if (state.failedCall !== null) return failure ?? "not run: an earlier call in this reply failed — check its result before finishing";
            return changed ? `${changed.replace(/ — .*$/, "")} — check the new page before finishing` : null;
    }
}
