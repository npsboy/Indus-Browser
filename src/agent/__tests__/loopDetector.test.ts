import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
    BUDGET_EXTENSION_TURNS, MAX_BUDGET_EXTENSIONS, NUDGE_AT, PROGRESS_MIN_PRODUCTIVE, REPEAT_WINDOW, STOP_AT, STRONG_AT,
    actionKey, comparePages, createLoopDetector, fingerprint, screenshotThumb, shouldExtendBudget,
    type PageFingerprint, type Thumb,
} from "../loopDetector";

const TAB = "tab-1";
/** A text-snapshot fingerprint. */
const dom = (text: string, url = "http://site/page"): PageFingerprint => fingerprint(`${TAB} ${url}`, "dom", text, `elements of ${text}`);
const visual = (thumb: Thumb | undefined, elements = "[1] canvas \"Picture\"", url = "http://site/canvas"): PageFingerprint =>
    fingerprint(`${TAB} ${url}`, "visual", elements, elements, thumb);

type Step = { before: PageFingerprint; after: PageFingerprint; actions: string[]; mutated?: boolean };

/** Feeds the steps and returns each turn's verdict. */
function replay(steps: Step[]) {
    const detector = createLoopDetector();
    const verdicts = steps.map(s => detector.record({ ...s, mutated: s.mutated ?? false }));
    return { detector, verdicts, stages: verdicts.map((v, i) => v.stage ? `${i + 1}:${v.stage}` : null).filter(Boolean) };
}

/** The same action, n times, on a page that never changes. */
const sameClicks = (n: number, page = dom("[1] button \"Save\"")): Step[] =>
    Array.from({ length: n }, () => ({ before: page, after: page, actions: ["click button \"Save\""] }));

// ---- Action identity ----

test("actionKey: same element and arguments match, whatever the label number or wording", () => {
    const a = actionKey("click", { label: "4", element: 'button "Save" (expanded)', explanation: "Save it", risk: true });
    const b = actionKey("click", { label: "9", element: 'button "Save"', explanation: "Trying again", note: "n" });
    assert.equal(a, b);
    assert.equal(actionKey("fill", { label: "2", element: 'input "Name" value="Al"', text: "Bo" }), actionKey("fill", { label: "3", element: 'input "Name" value=""', text: "Bo" }));
    assert.notEqual(actionKey("fill", { element: 'input "Name"', text: "Bo" }), actionKey("fill", { element: 'input "Name"', text: "Cy" }));
    assert.notEqual(actionKey("click", { element: 'button "Save"' }), actionKey("click", { element: 'button "Save"', click_count: 2 }));
});

test("actionKey: targetless actions compare tool and arguments (order doesn't matter); takeovers by tool only", () => {
    assert.equal(actionKey("navigate", { url: "http://a", new_tab: true }), actionKey("navigate", { new_tab: true, url: "http://a", explanation: "x" }));
    assert.notEqual(actionKey("keypress", { key: "Enter" }), actionKey("keypress", { key: "Tab" }));
    assert.equal(actionKey("click", { label: "7" }), "click #7"); // Label not on screen: no element known.
    assert.equal(actionKey("request_takeover", { reason: "Please sign in" }), actionKey("request_takeover", { reason: "Sign in, then click Done" }));
});

// ---- Escalation stages ----

test("the same action with no effect: nudge, stronger model, then stop, at 3 / 5 / 8 repeats", () => {
    const { verdicts, stages } = replay(sameClicks(STOP_AT + 1));
    assert.equal(verdicts[0].kind, "no-effect");
    assert.equal(verdicts[0].repeat, false); // The first time is not a repeat yet.
    assert.equal(verdicts[0].streak, 0);
    assert.deepEqual(verdicts.map(v => v.streak), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(stages, [`${NUDGE_AT + 1}:nudge`, `${STRONG_AT + 1}:strong`, `${STOP_AT + 1}:stop`]);
});

test("two repeats are not enough for a nudge (the tile task clicks one tile three times in a row legitimately)", () => {
    const { stages, verdicts } = replay(sameClicks(3));
    assert.deepEqual(stages, []);
    assert.equal(verdicts[2].streak, 2);
});

test("an action that changes the page resets the streak", () => {
    const page = dom("[1] button \"Save\"");
    const steps: Step[] = [...sameClicks(3, page), { before: page, after: dom("Saved!"), actions: ["click button \"Other\""] }, ...sameClicks(3, page)];
    const { verdicts, stages } = replay(steps);
    assert.equal(verdicts[3].kind, "productive");
    assert.equal(verdicts[3].streak, 0);
    // The click before it was already seen, so it repeats straight away; still under the nudge.
    assert.deepEqual(verdicts.slice(4).map(v => v.streak), [1, 2, 3]);
    assert.deepEqual(stages, ["7:nudge"]);
});

test("turns without page actions (notes, view, read_page, wait) don't break or extend a streak", () => {
    const page = dom("[1] button \"Save\"");
    const steps: Step[] = [];
    for (const s of sameClicks(NUDGE_AT + 1, page)) steps.push(s, { before: page, after: page, actions: [] });
    const { verdicts, stages } = replay(steps);
    assert.ok(verdicts.filter((_, i) => i % 2 === 1).every(v => v.kind === "neutral"));
    assert.deepEqual(stages, [`${2 * NUDGE_AT + 1}:nudge`]);
});

test("live page whose snapshot changes every turn: fails open, never a nudge", () => {
    let tick = 0;
    const ticker = () => dom(`AAPL ${100 + tick++}.00\n[1] button "Add to watchlist"`);
    const steps: Step[] = [];
    let before = ticker();
    for (let i = 0; i < 20; i++) {
        const after = ticker();
        steps.push({ before, after, actions: ["click button \"Add to watchlist\""], mutated: true });
        before = after;
    }
    const { verdicts, stages } = replay(steps);
    assert.deepEqual(stages, []);
    assert.ok(verdicts.every(v => v.kind === "productive" && v.streak === 0));
});

test("looks the same but the DOM mutated (a tile's colour): unknown, resets the streak", () => {
    const tiles = dom('[1] button "Tile row 1 column 1"');
    const steps: Step[] = [...sameClicks(3, tiles), ...Array.from({ length: 10 }, () => ({ before: tiles, after: tiles, actions: ["click button \"Save\""], mutated: true }))];
    const { verdicts, stages } = replay(steps);
    assert.equal(verdicts[3].kind, "unknown");
    assert.ok(verdicts.slice(3).every(v => v.streak === 0));
    assert.deepEqual(stages, []);
});

test("going back and forth between two pages (A→B→A→B) counts as repeats", () => {
    const verify = dom("Enter the code", "http://site/verify");
    const portal = dom("Your code: PX-1", "http://site/portal");
    const steps: Step[] = [];
    for (let i = 0; i < 6; i++) {
        steps.push({ before: verify, after: portal, actions: ['navigate {"url":"http://site/portal"}'] });
        steps.push({ before: portal, after: verify, actions: ['navigate {"url":"http://site/verify"}'] });
    }
    const { verdicts, stages } = replay(steps);
    assert.deepEqual(verdicts.slice(0, 2).map(v => v.kind), ["productive", "productive"]);
    assert.deepEqual(verdicts.slice(2, 5).map(v => [v.kind, v.streak]), [["cycle", 1], ["cycle", 2], ["cycle", 3]]);
    assert.deepEqual(stages, ["5:nudge", "7:strong", "10:stop"]);
});

test("paging forward through different pages is never a cycle", () => {
    const steps: Step[] = Array.from({ length: 15 }, (_, i) => ({ before: dom(`Orders page ${i + 1}`), after: dom(`Orders page ${i + 2}`), actions: ["click button \"Next\""] }));
    assert.deepEqual(replay(steps).stages, []);
});

test("repeated takeovers on an unchanged page escalate; a takeover after which the page changed resets", () => {
    const checkout = dom('[1] input "Card number" value=""');
    const takeovers: Step[] = Array.from({ length: STOP_AT + 1 }, () => ({ before: checkout, after: checkout, actions: [actionKey("request_takeover", { reason: "please" })] }));
    assert.deepEqual(replay(takeovers).stages, ["4:nudge", "6:strong", "9:stop"]);
    const helped: Step[] = [...takeovers.slice(0, 3), { before: checkout, after: dom('[1] input "Card number" value="•••• 4242"'), actions: ["request_takeover"] }];
    assert.equal(replay(helped).verdicts[3].streak, 0);
});

test("a repeat must be within the last REPEAT_WINDOW action turns", () => {
    const page = dom("[1] button \"Save\"");
    const filler: Step[] = Array.from({ length: REPEAT_WINDOW }, (_, i) => ({ before: page, after: page, actions: [`click button "Other ${i}"`] }));
    const { verdicts } = replay([sameClicks(1, page)[0], ...filler, sameClicks(1, page)[0]]);
    assert.equal(verdicts[verdicts.length - 1].repeat, false);
});

test("text snapshot before and screenshot after: unclear, leaves the streak alone; a different URL still counts as changed", () => {
    const page = dom("[1] button \"Save\"");
    const shot = fingerprint(`${TAB} http://site/page`, "visual", "elements of [1] button \"Save\"", "elements of [1] button \"Save\"", { width: 1, height: 1, data: new Uint8Array([0]) });
    const { verdicts } = replay([...sameClicks(3, page), { before: page, after: shot, actions: ["click button \"Save\""] }]);
    assert.equal(verdicts[3].kind, "unclear");
    assert.equal(verdicts[3].streak, 2);
    assert.equal(comparePages(page, fingerprint(`${TAB} http://site/other`, "visual", "x", "y")), "changed");
});

// ---- Screenshot mode (canvas) ----

const W = 1200, H = 700;
function canvasPage(extra = ""): Promise<Buffer> {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#fafafa"/>`
        + `<rect x="100" y="80" width="640" height="400" fill="#f3f1ea"/><circle cx="620" cy="370" r="45" fill="#e53935"/>`
        + `<rect x="300" y="250" width="90" height="90" fill="#fb8c00"/><text x="100" y="560" font-size="16">Click the red circle in the picture.</text>${extra}</svg>`;
    return sharp(Buffer.from(svg)).png().toBuffer();
}

test("canvas in screenshot mode: a selection ring counts as a change, the same picture as no effect", async () => {
    const plain = await screenshotThumb(await canvasPage());
    const ringed = await screenshotThumb(await canvasPage('<circle cx="620" cy="370" r="45" fill="none" stroke="#111" stroke-width="6"/>'));
    const ringedDataUrl = await screenshotThumb(`data:image/png;base64,${(await canvasPage('<circle cx="620" cy="370" r="45" fill="none" stroke="#111" stroke-width="6"/>')).toString("base64")}`);
    assert.ok(plain && ringed && ringedDataUrl);
    const first = { before: visual(plain), after: visual(ringed), actions: ["click canvas \"Picture\""] };
    // Clicking the same spot again: the ring is already there, nothing changes.
    const again = { before: visual(ringed), after: visual(ringedDataUrl), actions: ["click canvas \"Picture\""] };
    const { verdicts, stages } = replay([first, again, again, again, again]);
    assert.equal(verdicts[0].kind, "productive");
    assert.deepEqual(verdicts.slice(1).map(v => v.kind), ["no-effect", "no-effect", "no-effect", "no-effect"]);
    assert.deepEqual(stages, ["5:nudge"]);
});

test("screenshot thumbnails: a changed digit counts as a change; a screenshot without a thumbnail can't be compared", async () => {
    const qty = async (n: string) => screenshotThumb(await canvasPage(`<text x="300" y="650" font-size="14">Quantity: ${n}</text>`));
    assert.equal(comparePages(visual(await qty("3")), visual(await qty("4"))), "changed");
    assert.equal(comparePages(visual(await qty("3")), visual(await qty("3"))), "same");
    assert.equal(comparePages(visual(undefined), visual(undefined)), "unclear");
    assert.equal(await screenshotThumb("data:image/png;base64,bm90IGFuIGltYWdl"), undefined);
});

// ---- Budget extension ----

test("budget: extended when the checklist advanced or the page kept changing, never while looping, at most twice", () => {
    const base = { extensionsUsed: 0, checklistDoneAtStretchStart: 1, checklistDoneNow: 1, recentProductive: 0, streak: 0 };
    assert.equal(shouldExtendBudget({ ...base, checklistDoneNow: 2 }).extend, true);
    assert.equal(shouldExtendBudget({ ...base, recentProductive: PROGRESS_MIN_PRODUCTIVE }).extend, true);
    assert.equal(shouldExtendBudget({ ...base, recentProductive: PROGRESS_MIN_PRODUCTIVE, streak: 2 }).extend, false);
    assert.equal(shouldExtendBudget({ ...base, recentProductive: PROGRESS_MIN_PRODUCTIVE - 1 }).extend, false);
    assert.equal(shouldExtendBudget({ ...base, checklistDoneNow: 5, extensionsUsed: MAX_BUDGET_EXTENSIONS }).extend, false);
    assert.ok(BUDGET_EXTENSION_TURNS > 0);
});

test("budget: productiveTurns counts only productive action turns in the window", () => {
    const detector = createLoopDetector();
    const page = dom("a");
    for (let i = 0; i < 4; i++) detector.record({ before: dom(`p${i}`), after: dom(`p${i + 1}`), actions: [`click ${i}`], mutated: false });
    detector.record({ before: page, after: page, actions: ["click x"], mutated: false });
    detector.record({ before: page, after: page, actions: [], mutated: false });
    assert.equal(detector.productiveTurns(10), 4);
    assert.equal(detector.productiveTurns(2), 1);
});
