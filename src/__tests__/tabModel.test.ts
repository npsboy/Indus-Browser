import { test } from "node:test";
import assert from "node:assert/strict";
import {
    activateTab,
    commitTabUrl,
    defaultTabs,
    insertTab,
    layoutPageViews,
    makeTab,
    MAX_CLOSED_TABS,
    navigateTab,
    NEW_TAB_URL,
    HISTORY_URL,
    normalizeTabs,
    pickAgentTab,
    pushClosed,
    removeOtherTabs,
    removeTab,
    reorderTabs,
    restoreTab,
    stepTabHistory,
    type ClosedTab,
    type TabData,
} from "../tabModel";

let counter = 0;
const makeId = () => `new${++counter}`;

/** Tabs a..n with the first (or `active`) active. */
function tabs(ids: string[], active = ids[0], url = (id: string) => `https://${id}.test/`): TabData[] {
    return ids.map((id) => makeTab(id, url(id), id === active));
}

const ids = (list: TabData[]) => list.map((t) => t.id);
const activeId = (list: TabData[]) => list.find((t) => t.isActive)?.id;

test("removeTab: the right neighbour takes over, else the left", () => {
    const list = tabs(["a", "b", "c"], "b");
    const right = removeTab(list, "b", makeId);
    assert.deepEqual(ids(right.tabs), ["a", "c"]);
    assert.equal(activeId(right.tabs), "c");
    assert.equal(right.activatedId, "c");
    assert.equal(right.closed?.index, 1);

    const last = removeTab(tabs(["a", "b", "c"], "c"), "c", makeId);
    assert.equal(activeId(last.tabs), "b");
});

test("removeTab: closing a background tab leaves the active one", () => {
    const result = removeTab(tabs(["a", "b", "c"], "a"), "c", makeId);
    assert.deepEqual(ids(result.tabs), ["a", "b"]);
    assert.equal(activeId(result.tabs), "a");
    assert.equal(result.activatedId, undefined);
});

test("removeTab: the last tab becomes a New Tab; a lone New Tab stays", () => {
    const result = removeTab(tabs(["a"]), "a", makeId);
    assert.equal(result.tabs.length, 1);
    assert.equal(result.tabs[0].url, NEW_TAB_URL);
    assert.equal(result.tabs[0].isActive, true);
    assert.notEqual(result.tabs[0].id, "a");
    assert.equal(result.closed?.tab.id, "a");

    const lone = [makeTab("n", NEW_TAB_URL, true)];
    const same = removeTab(lone, "n", makeId);
    assert.equal(same.tabs, lone);
    assert.equal(same.closed, undefined);
});

test("removeTab: a closed New Tab isn't remembered", () => {
    const list = [makeTab("a", "https://a.test/", false), makeTab("n", NEW_TAB_URL, true)];
    assert.equal(removeTab(list, "n", makeId).closed, undefined);
});

test("insertTab: after its opener and the opener's earlier tabs; activates unless background", () => {
    const openers = new Map<string, string>();
    const openerOf = (id: string) => openers.get(id);
    let list = tabs(["a", "b", "c"], "a");

    list = insertTab(list, makeTab("x", "https://x.test/", false), { openerId: "a", background: true }, openerOf);
    openers.set("x", "a");
    assert.deepEqual(ids(list), ["a", "x", "b", "c"]);
    assert.equal(activeId(list), "a");

    list = insertTab(list, makeTab("y", "https://y.test/", false), { openerId: "a", background: true }, openerOf);
    openers.set("y", "a");
    assert.deepEqual(ids(list), ["a", "x", "y", "b", "c"]);

    list = insertTab(list, makeTab("z", "https://z.test/", false), {}, openerOf);
    assert.deepEqual(ids(list), ["a", "x", "y", "b", "c", "z"]);
    assert.equal(activeId(list), "z");
    assert.equal(list.filter((t) => t.isActive).length, 1);
});

test("activateTab: one active tab; no change returns the same array", () => {
    const list = tabs(["a", "b"], "a");
    assert.equal(activateTab(list, "a"), list);
    const next = activateTab(list, "b");
    assert.equal(activeId(next), "b");
    assert.equal(next.filter((t) => t.isActive).length, 1);
});

test("removeOtherTabs + pushClosed + restoreTab: reopened left to right, at their places", () => {
    const list = tabs(["a", "b", "c", "d"], "a");
    const { tabs: kept, closed } = removeOtherTabs(list, "b", false);
    assert.deepEqual(ids(kept), ["b"]);
    assert.equal(activeId(kept), "b");

    let stack = pushClosed([], closed);
    let current = kept;
    const reopened: string[] = [];
    while (stack.length) {
        const [top, ...rest] = stack;
        current = restoreTab(current, top);
        reopened.push(top.tab.id);
        stack = rest;
    }
    assert.deepEqual(reopened, ["a", "c", "d"]);
    assert.deepEqual(ids(current), ["a", "b", "c", "d"]);
    assert.equal(activeId(current), "d");
});

test("removeOtherTabs: only to the right", () => {
    const { tabs: kept, closed } = removeOtherTabs(tabs(["a", "b", "c", "d"], "d"), "b", true);
    assert.deepEqual(ids(kept), ["a", "b"]);
    assert.equal(activeId(kept), "b");
    assert.deepEqual(closed.map((c) => c.tab.id), ["d", "c"]);
});

test("pushClosed: newest first, bounded", () => {
    let stack: ClosedTab[] = [];
    for (let i = 0; i < MAX_CLOSED_TABS + 5; i++) {
        stack = pushClosed(stack, [{ tab: makeTab(`t${i}`, `https://t${i}.test/`, false), index: 0 }]);
    }
    assert.equal(stack.length, MAX_CLOSED_TABS);
    assert.equal(stack[0].tab.id, `t${MAX_CLOSED_TABS + 4}`);
});

test("navigateTab drops forward history; commitTabUrl pushes or replaces", () => {
    let tab = makeTab("a", "https://a.test/1", true);
    tab = navigateTab(tab, "https://a.test/2");
    tab = navigateTab(tab, "https://a.test/3");
    assert.deepEqual(tab.history, ["https://a.test/1", "https://a.test/2", "https://a.test/3"]);

    const back = stepTabHistory(stepTabHistory(tab, -1)!, -1)!;
    assert.equal(back.url, "https://a.test/1");
    assert.equal(back.historyIndex, 0);
    const branched = navigateTab(back, "https://b.test/");
    assert.deepEqual(branched.history, ["https://a.test/1", "https://b.test/"]);

    // A redirect after a typed URL replaces the entry.
    const redirected = commitTabUrl(branched, "https://b.test/home", true);
    assert.deepEqual(redirected.history, ["https://a.test/1", "https://b.test/home"]);
    assert.equal(redirected.historyIndex, 1);

    // A link click adds one.
    const clicked = commitTabUrl(redirected, "https://b.test/page", false);
    assert.deepEqual(clicked.history, ["https://a.test/1", "https://b.test/home", "https://b.test/page"]);

    // Committing the current entry again changes nothing.
    assert.equal(commitTabUrl(clicked, "https://b.test/page", false), clicked);
});

test("stepTabHistory: null at either end", () => {
    const tab = makeTab("a", "https://a.test/", true);
    assert.equal(stepTabHistory(tab, -1), null);
    assert.equal(stepTabHistory(tab, 1), null);
});

test("reorderTabs: follows the order; same order returns the same array", () => {
    const list = tabs(["a", "b", "c"]);
    assert.equal(reorderTabs(list, ["a", "b", "c"]), list);
    assert.deepEqual(ids(reorderTabs(list, ["c", "a", "b"])), ["c", "a", "b"]);
    assert.deepEqual(ids(reorderTabs(list, ["b"])), ["b", "a", "c"]);
});

test("pickAgentTab: previous tab, else a usable active tab, else none", () => {
    const list = [makeTab("a", "https://a.test/", false), makeTab("h", HISTORY_URL, true), makeTab("n", NEW_TAB_URL, false)];
    assert.equal(pickAgentTab(list, "a", new Set()), "a");
    // Taken by another running agent: not reused; the active tab is internal, so none.
    assert.equal(pickAgentTab(list, "a", new Set(["a"])), null);
    assert.equal(pickAgentTab(list, "gone", new Set()), null);
    assert.equal(pickAgentTab(activateTab(list, "n"), undefined, new Set()), "n");
    assert.equal(pickAgentTab(activateTab(list, "a"), undefined, new Set()), "a");
    assert.equal(pickAgentTab(activateTab(list, "a"), undefined, new Set(["a"])), null);
});

test("layoutPageViews: every view gets the page area; only the active web tab shows", () => {
    const list = [makeTab("a", "https://a.test/", true), makeTab("b", "https://b.test/", false)];
    const area = { x: 0.4, y: 88.6, width: 1000.2, height: 600 };
    const placements = layoutPageViews(list, ["a", "b"], area, new Set());
    assert.deepEqual(placements.map((p) => p.bounds), [
        { x: 0, y: 89, width: 1000, height: 600 },
        { x: 0, y: 89, width: 1000, height: 600 },
    ]);
    assert.deepEqual(placements.map((p) => p.visible), [true, false]);
    // An error page (drawn by the UI) hides the view.
    assert.deepEqual(layoutPageViews(list, ["a", "b"], area, new Set(["a"])).map((p) => p.visible), [false, false]);
});

test("normalizeTabs: drops junk, keeps one active, dedupes ids", () => {
    assert.equal(normalizeTabs([], makeId), null);
    assert.equal(normalizeTabs("nope", makeId), null);
    const restored = normalizeTabs([
        { id: "a", url: "https://a.test/", isActive: true, history: ["https://a.test/"], historyIndex: 7 },
        { id: "a", url: "", isActive: true },
        { url: 5 },
    ], makeId)!;
    assert.equal(restored.length, 3);
    assert.equal(new Set(ids(restored)).size, 3);
    assert.equal(restored.filter((t) => t.isActive).length, 1);
    assert.equal(restored[0].historyIndex, 0);
    assert.equal(restored[1].url, NEW_TAB_URL);
});

test("defaultTabs: incognito starts with one tab (its link or a New Tab)", () => {
    assert.deepEqual(defaultTabs(true, makeId).map((t) => t.url), [NEW_TAB_URL]);
    assert.deepEqual(defaultTabs(true, makeId, "https://x.test/").map((t) => t.url), ["https://x.test/"]);
    assert.equal(defaultTabs(false, makeId).filter((t) => t.isActive).length, 1);
});
