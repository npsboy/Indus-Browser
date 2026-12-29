/**
 * Loop detection (PLAN.md 2.8): does the agent keep doing something that changes nothing?
 * Pure rules, no Electron here (sharp only for screenshot thumbnails), so they can be unit-tested;
 * agent.ts feeds it one record per model turn.
 *
 * Page state ("fingerprint") is taken from what the agent already receives each turn, in main:
 * - text snapshot mode: a hash of the URL + the snapshot text (labelled elements with their values
 *   and checked states, plus the visible text). No extra page script.
 * - screenshot mode: URL + a hash of the element list + a downscaled greyscale copy of the raw
 *   screenshot (before labels are drawn), compared fuzzily, so canvas and colour-only changes count.
 * A second signal, DOM mutations during the turn's actions (pageActivity.ts), turns "looks the same"
 * into "unknown" (tile colours, styles the snapshot doesn't show): fail open.
 *
 * A turn that ran page actions (clicks, typing, navigation, keys, scrolls, takeovers; also ones
 * that failed or were denied) is one of:
 * - productive: the page changed, and not into a state this same action already led to recently;
 * - no-effect: the page looks the same and nothing mutated;
 * - a cycle step: the same action from the same page led to the same new page as before (A→B→A→B);
 * - unknown: looks the same but the DOM mutated;
 * - unclear: can't be compared (a text snapshot before, a screenshot after, or the other way round).
 * A no-effect turn or cycle step that REPEATS an earlier one (same page before, same actions, same
 * outcome, within the last REPEAT_WINDOW action turns) adds 1 to the streak; a first-time no-effect
 * turn or an unclear one leaves it as is; a productive or unknown turn resets it. Turns without page
 * actions (notes, view, read_page, wait) are neutral.
 *
 * Escalation by streak: NUDGE_AT → hedged notice in the transcript; STRONG_AT → the stronger model
 * for a few turns; STOP_AT → ask the user (takeover card). Each stage fires once, when the streak
 * reaches it.
 *
 * Accuracy, measured on the recorded benchmark traces (eval/results, 5 runs, 65 task runs with
 * aligned logs, 390 turns with page actions; the trace hashes body.innerText + URL after each agent
 * reply, the log gives the actions):
 * - innerText + URL was unchanged after 87 of 189 actions that certainly had an effect (46%):
 *   75 were field values (fill/type/select: innerText leaves out input values; the agent's snapshot
 *   shows them as value="…", so its hash changes) and 12 were tile colour changes (no text at all;
 *   the mutation signal sees the style attribute change). So the agent's snapshot hash plus the
 *   mutation signal should leave none of those 189 looking unchanged (by construction, not measured:
 *   the traces don't hold the agent's snapshot).
 * - live ticker / carousel: hash changed after 8 of 8 action turns; spinner: 4 of 4 (the page keeps
 *   changing): fail open, no detection there (accepted in the plan; the turn budget is the backstop).
 * - canvas (text mode): 30 of 30 looked unchanged, including clicks that drew a selection ring;
 *   only screenshot mode can see those (thumbnail test: a 6px ring changes ~235 of 93,200 pixels,
 *   a 1px text caret 7, a changed digit at 14px 5; threshold THUMB_MIN_CHANGED_PIXELS).
 * - SPA / same-URL pagination: unchanged after 4 of 22 action turns, none with a known effect.
 * Replaying this detector (the code below) over the same 65 logged runs, with the snapshot
 * approximated as above (value changes and logged DOM/URL changes as "mutated"): it reaches a stage
 * 19 times (8 nudges, 7 stronger-model, 4 stop; no reset after a stop in the replay), all in 5
 * runs that really were looping: canvas-click ×2 (the canvas centre clicked again and again,
 * ArrowRight, then request_takeover on an unchanged page), multitab-code in phase2 and 4a-4d
 * (request_takeover 5+ times in a row on an unchanged page, auto-answered "done" in eval mode) and
 * in 4e (the portal↔verify navigate cycle). None in the other 60 runs. The tile task clicks one tile
 * 3× in a row legitimately (a colour cycle): 2 repeats, below NUDGE_AT, and "unknown" anyway with the
 * mutation signal. Caveat: the trace hash is innerText, not the agent's snapshot, and the old logs
 * carry no mutation counts; agent.ts logs one "[Agent] Loop check" line per action turn so the next
 * benchmark runs measure the real signal.
 */
import { createHash } from "crypto";
import sharp from "sharp";

// ---- Page fingerprints ------------------------------------------------------------------------

/** Downscaled greyscale screenshot. */
export type Thumb = { width: number; height: number; data: Uint8Array };

export type PageFingerprint = {
    /** Where the agent is: its tab and URL. */
    url: string | null;
    /** dom: text snapshot; visual: screenshot + element list. */
    kind: "dom" | "visual";
    /** sha1 of the observation text: the whole snapshot (dom) or the element list (visual). */
    textHash: string;
    /** sha1 of the element list alone: the part both kinds have, for comparing across a switch. */
    elementsHash: string;
    thumb?: Thumb;
};

/** Width of the screenshot thumbnail. Small text changes (a digit at 14px) still show at this size. */
export const THUMB_WIDTH = 400;
/** A thumbnail pixel counts as changed when its grey level moved by more than this. */
export const THUMB_PIXEL_DELTA = 32;
/** Thumbnails differ when at least this many pixels changed. A blinking caret may exceed it: that only fails open. */
export const THUMB_MIN_CHANGED_PIXELS = 3;

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/** `text`: what the observation showed (dom: the snapshot; visual: the element list); `elements`: the element list. */
export function fingerprint(url: string | null, kind: PageFingerprint["kind"], text: string, elements: string, thumb?: Thumb): PageFingerprint {
    return { url, kind, textHash: sha1(text), elementsHash: sha1(elements), ...(thumb ? { thumb } : {}) };
}

/** The thumbnail of a screenshot (data URL or raw image bytes); undefined if it can't be read. */
export async function screenshotThumb(image: string | Buffer): Promise<Thumb | undefined> {
    try {
        const input = typeof image === "string" ? Buffer.from(image.replace(/^data:image\/\w+;base64,/, ""), "base64") : image;
        const { data, info } = await sharp(input)
            .resize({ width: THUMB_WIDTH })
            .greyscale()
            .raw()
            .toBuffer({ resolveWithObject: true });
        // greyscale() may keep an alpha channel; keep the first channel of each pixel.
        if (info.channels === 1) return { width: info.width, height: info.height, data: new Uint8Array(data) };
        const grey = new Uint8Array(info.width * info.height);
        for (let i = 0; i < grey.length; i++) grey[i] = data[i * info.channels];
        return { width: info.width, height: info.height, data: grey };
    } catch {
        return undefined;
    }
}

/** Pixels whose grey level moved by more than THUMB_PIXEL_DELTA; Infinity if the sizes differ. */
export function changedPixels(a: Thumb, b: Thumb): number {
    if (a.width !== b.width || a.height !== b.height) return Infinity;
    let n = 0;
    for (let i = 0; i < a.data.length; i++) if (Math.abs(a.data[i] - b.data[i]) > THUMB_PIXEL_DELTA) n++;
    return n;
}

/**
 * Whether two fingerprints show the same page state. "unclear" when they can't be compared fully:
 * one is a text snapshot and the other a screenshot (then only the URL and element list are
 * compared, and a difference there still means "changed"), or a screenshot has no thumbnail.
 */
export function comparePages(a: PageFingerprint, b: PageFingerprint): "same" | "changed" | "unclear" {
    if (a.url !== b.url || a.elementsHash !== b.elementsHash) return "changed";
    if (a.kind !== b.kind) return "unclear";
    if (a.textHash !== b.textHash) return "changed";
    if (a.thumb && b.thumb) return changedPixels(a.thumb, b.thumb) < THUMB_MIN_CHANGED_PIXELS ? "same" : "changed";
    // A screenshot without a thumbnail (it couldn't be read) can't show a canvas or colour change.
    return a.kind === "visual" ? "unclear" : "same";
}

export const samePage = (a: PageFingerprint, b: PageFingerprint): boolean => comparePages(a, b) === "same";

// ---- Action identity --------------------------------------------------------------------------

/**
 * Strips per-render state (checked/expanded/value/selected text/...) from an element's description
 * so the same physical element still matches itself across renders even as it toggles, gets typed
 * into, or shows a changing live count.
 */
export function stableElementKey(description: string): string {
    return description
        .replace(/\s*value="[^"]*"/g, "")
        .replace(/\s*selected="[^"]*"/g, "")
        .replace(/\s*\((?:checked|expanded|selected|disabled|editable)\)/g, "")
        .trim();
}

/** JSON with sorted keys, so argument order doesn't matter. */
function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") {
        return `{${Object.keys(value as object).sort().map(k => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

/**
 * One call's identity for "same action on the same target": the tool, the element it hit (labels
 * are renumbered every step, so by the element's description) or its label if none is known, and
 * its other arguments (the text typed, the key, the URL, coordinates in grid mode). The model's
 * wording (explanation, note, risk) and takeover reasons don't count.
 */
export function actionKey(tool: string, params: Record<string, unknown>): string {
    if (tool === "request_takeover") return tool;
    const { explanation: _e, note: _n, risk: _r, label, element, ...rest } = params;
    const target = typeof element === "string" ? stableElementKey(element) : label !== undefined ? `#${String(label)}` : "";
    const args = Object.keys(rest).length > 0 ? stableJson(rest) : "";
    return [tool, target, args].filter(Boolean).join(" ");
}

// ---- The detector -----------------------------------------------------------------------------

/** One model turn that ran page actions, with the page before and after it. */
export type TurnRecord = {
    /** Observation the turn was planned on. */
    before: PageFingerprint;
    /** The next observation. */
    after: PageFingerprint;
    /** actionKey of each page action the turn ran (or tried), in order. Empty = a neutral turn. */
    actions: string[];
    /** The DOM mutated or the page navigated during the turn's actions (pageActivity.ts). */
    mutated: boolean;
};

export type TurnKind = "neutral" | "productive" | "no-effect" | "cycle" | "unknown" | "unclear";
export type LoopStage = "nudge" | "strong" | "stop";

export type LoopVerdict = {
    kind: TurnKind;
    /** This turn repeats an earlier no-effect turn or cycle step. */
    repeat: boolean;
    /** Consecutive repeats so far. */
    streak: number;
    /** The escalation stage this turn reached, if it just reached one. */
    stage: LoopStage | null;
};

/** Repeats in a row from which a hedged notice goes into the transcript (no model call). */
export const NUDGE_AT = 3;
/** ... from which the stronger model takes the next turns. */
export const STRONG_AT = 5;
/** ... from which the run stops and asks the user. */
export const STOP_AT = 8;
/** Earlier action turns a repeat is looked for in. */
export const REPEAT_WINDOW = 12;

type Entry = { record: TurnRecord; key: string; kind: TurnKind };

export type LoopDetector = {
    /** Classifies one turn and updates the streak. */
    record(turn: TurnRecord): LoopVerdict;
    streak(): number;
    /** Sets the streak back to 0 (e.g. after the user helped); history is kept. */
    resetStreak(): void;
    /** Productive turns among the last `window` action turns (the budget extension's "page kept changing"). */
    productiveTurns(window: number): number;
};

export function createLoopDetector(): LoopDetector {
    const history: Entry[] = [];
    let streak = 0;

    function record(turn: TurnRecord): LoopVerdict {
        if (turn.actions.length === 0) return { kind: "neutral", repeat: false, streak, stage: null };
        const key = turn.actions.join(" + ");
        const comparison = comparePages(turn.before, turn.after);
        let kind: TurnKind;
        if (comparison === "unclear") kind = "unclear"; // E.g. switched between text and screenshot: can't tell.
        else if (comparison === "same") kind = turn.mutated ? "unknown" : "no-effect";
        else kind = "productive";

        const recent = history.slice(-REPEAT_WINDOW);
        let repeat = false;
        if (kind === "no-effect") {
            repeat = recent.some(e => e.kind === "no-effect" && e.key === key && samePage(e.record.before, turn.before));
        } else if (kind === "productive") {
            // The same action from the same page led to the same page as before: going round in circles.
            const cycle = recent.some(e => (e.kind === "productive" || e.kind === "cycle") && e.key === key
                && samePage(e.record.before, turn.before) && samePage(e.record.after, turn.after));
            if (cycle) { kind = "cycle"; repeat = true; }
        }
        history.push({ record: turn, key, kind });
        if (history.length > REPEAT_WINDOW * 2) history.splice(0, history.length - REPEAT_WINDOW * 2);

        const before = streak;
        if (repeat) streak++;
        else if (kind === "productive" || kind === "unknown") streak = 0;
        // A first-time no-effect turn, and one that can't be compared ("unclear"), leave the streak as is.
        let stage: LoopStage | null = null;
        if (streak > before) {
            if (streak === NUDGE_AT) stage = "nudge";
            else if (streak === STRONG_AT) stage = "strong";
            else if (streak === STOP_AT) stage = "stop";
        }
        return { kind, repeat, streak, stage };
    }

    return {
        record,
        streak: () => streak,
        resetStreak: () => { streak = 0; },
        productiveTurns: (window: number) => history.slice(-window).filter(e => e.kind === "productive").length,
    };
}

// ---- Budget extension -------------------------------------------------------------------------

/** Turns added when the turn budget runs out while the agent is still making progress. */
export const BUDGET_EXTENSION_TURNS = 20;
/** Time added with it (per run, user waits and pauses excluded). */
export const BUDGET_EXTENSION_MS = 3 * 60 * 1000;
export const MAX_BUDGET_EXTENSIONS = 2;
/** Action turns looked at for "the page kept changing". */
export const PROGRESS_WINDOW = 10;
/** Productive turns among them that count as "kept changing". */
export const PROGRESS_MIN_PRODUCTIVE = 5;

export type BudgetProgress = {
    extensionsUsed: number;
    /** Checklist items done when the current stretch started, and now. */
    checklistDoneAtStretchStart: number;
    checklistDoneNow: number;
    /** Productive turns among the last PROGRESS_WINDOW action turns. */
    recentProductive: number;
    /** The loop detector's current streak. */
    streak: number;
};

/** Whether to extend the budget instead of stopping: the checklist advanced, or the page kept changing and the agent isn't looping. */
export function shouldExtendBudget(p: BudgetProgress): { extend: boolean; why: string } {
    if (p.extensionsUsed >= MAX_BUDGET_EXTENSIONS) return { extend: false, why: `already extended ${p.extensionsUsed} times` };
    if (p.checklistDoneNow > p.checklistDoneAtStretchStart) {
        return { extend: true, why: `the checklist advanced (${p.checklistDoneAtStretchStart} → ${p.checklistDoneNow} done)` };
    }
    if (p.streak === 0 && p.recentProductive >= PROGRESS_MIN_PRODUCTIVE) {
        return { extend: true, why: `the page kept changing (${p.recentProductive} of the last ${PROGRESS_WINDOW} action turns)` };
    }
    return { extend: false, why: p.streak > 0 ? "the agent seems to be repeating itself" : "no recent progress" };
}
