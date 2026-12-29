import { test } from "node:test";
import assert from "node:assert/strict";
import {
    addTabToGroup, groupTabs, isTabHidden, makeTab, moveGroup, normalizeGroups, normalizeTabs, regroupMoved,
    removeTabFromGroup, tidyGroups, ungroup, type TabData, type TabGroup,
} from "../tabModel";

const list = (ids: string[], active = ids[0]): TabData[] => ids.map((id) => makeTab(id, `https://${id}.test/`, id === active));
const ids = (tabs: TabData[]) => tabs.map((t) => t.id);
const grp = (id: string, extra: Partial<TabGroup> = {}): TabGroup => ({ id, name: id, color: "blue", collapsed: false, ...extra });
const members = (tabs: TabData[], g: string) => ids(tabs.filter((t) => t.groupId === g));

test("groupTabs gathers the tabs next to the first one", () => {
    const r = groupTabs(list(["a", "b", "c", "d"]), [], ["b", "d"], grp("g"));
    assert.deepEqual(ids(r.tabs), ["a", "b", "d", "c"]);
    assert.deepEqual(members(r.tabs, "g"), ["b", "d"]);
    assert.equal(r.groups.length, 1);
});

test("addTabToGroup puts the tab at the end of the group, removeTabFromGroup right after it", () => {
    const base = groupTabs(list(["a", "b", "c", "d"]), [], ["b", "c"], grp("g"));
    const added = addTabToGroup(base.tabs, base.groups, "a", "g");
    assert.deepEqual(ids(added.tabs), ["b", "c", "a", "d"]);
    assert.deepEqual(members(added.tabs, "g"), ["b", "c", "a"]);
    const out = removeTabFromGroup(added.tabs, added.groups, "b");
    assert.deepEqual(ids(out.tabs), ["c", "a", "b", "d"]);
    assert.equal(out.tabs.find((t) => t.id === "b")?.groupId, undefined);
});

test("emptying a group removes it; ungroup keeps the tabs", () => {
    const base = groupTabs(list(["a", "b"]), [], ["a"], grp("g"));
    const out = removeTabFromGroup(base.tabs, base.groups, "a");
    assert.equal(out.groups.length, 0);
    const two = groupTabs(list(["a", "b", "c"]), [], ["a", "b"], grp("g"));
    const un = ungroup(two.tabs, two.groups, "g");
    assert.deepEqual(ids(un.tabs), ["a", "b", "c"]);
    assert.equal(un.groups.length, 0);
    assert.ok(un.tabs.every((t) => !t.groupId));
});

test("tidyGroups repairs scattered groups and unknown ids, and returns the same arrays when fine", () => {
    const scattered = list(["a", "b", "c", "d"]).map((t) => (t.id === "a" || t.id === "c" ? { ...t, groupId: "g" } : t.id === "d" ? { ...t, groupId: "ghost" } : t));
    const r = tidyGroups(scattered, [grp("g")]);
    assert.deepEqual(ids(r.tabs), ["a", "c", "b", "d"]);
    assert.equal(r.tabs.find((t) => t.id === "d")?.groupId, undefined);
    const again = tidyGroups(r.tabs, r.groups);
    assert.equal(again.tabs, r.tabs);
    assert.equal(again.groups, r.groups);
});

test("moveGroup moves the whole block; a tab inside another group snaps to that group's start", () => {
    const one = groupTabs(list(["a", "b", "c", "d", "e"]), [], ["b", "c"], grp("g1"));
    const two = groupTabs(one.tabs, one.groups, ["d", "e"], grp("g2"));
    assert.deepEqual(ids(moveGroup(two.tabs, "g1", null)), ["a", "d", "e", "b", "c"]);
    assert.deepEqual(ids(moveGroup(two.tabs, "g2", "b")), ["a", "d", "e", "b", "c"]);
    assert.deepEqual(ids(moveGroup(two.tabs, "g2", "c")), ["a", "d", "e", "b", "c"]);
    assert.equal(moveGroup(two.tabs, "g1", "c"), two.tabs);
});

test("regroupMoved: between two group tabs joins, beside own group stays, elsewhere leaves", () => {
    const g = groupTabs(list(["a", "b", "c", "d"]), [], ["b", "c"], grp("g"));
    // d dragged between b and c
    const joined = regroupMoved(["b", "d", "c", "a"].map((id) => g.tabs.find((t) => t.id === id) as TabData), "d");
    assert.equal(joined.find((t) => t.id === "d")?.groupId, "g");
    // c dragged out past the end of the group
    const left = regroupMoved(["a", "b", "d", "c"].map((id) => g.tabs.find((t) => t.id === id) as TabData), "c");
    assert.equal(left.find((t) => t.id === "c")?.groupId, undefined);
    // b swapped with c (still inside)
    const stay = regroupMoved(["a", "c", "b", "d"].map((id) => g.tabs.find((t) => t.id === id) as TabData), "b");
    assert.equal(stay.find((t) => t.id === "b")?.groupId, "g");
});

test("isTabHidden: collapsed groups hide tabs except the active tab and an agent group's agent tab", () => {
    const g = groupTabs(list(["a", "b", "c"], "a"), [], ["b", "c"], grp("g", { collapsed: true, sessionId: "s1" }));
    const agent = new Map([["s1", "c"]]);
    const hidden = (id: string, map = new Map<string, string>()) => isTabHidden(g.tabs.find((t) => t.id === id) as TabData, g.groups, map);
    assert.equal(hidden("a"), false);
    assert.equal(hidden("b"), true);
    assert.equal(hidden("c"), true);
    assert.equal(hidden("c", agent), false);
    assert.equal(hidden("b", agent), true);
    const open = groupTabs(list(["a", "b"]), [], ["b"], grp("g"));
    assert.equal(isTabHidden(open.tabs[1], open.groups, new Map()), false);
});

test("normalizeTabs keeps groupId and normalizeGroups drops junk", () => {
    const tabs = normalizeTabs([{ url: "https://a.test/", groupId: "g", isActive: true }, { url: "https://b.test/" }], () => "x");
    assert.equal(tabs?.[0].groupId, "g");
    const groups = normalizeGroups([{ id: "g", name: "N", color: "nope", collapsed: 1 }, { id: "g" }, { name: "no id" }, null]);
    assert.deepEqual(groups, [{ id: "g", name: "N", color: "grey", collapsed: true }]);
    assert.deepEqual(normalizeGroups("x"), []);
});

test("addTabToGroup at an index puts the tab among the group's tabs", () => {
    const base = groupTabs(list(["a", "b", "c", "d"]), [], ["b", "c"], grp("g"));
    assert.deepEqual(ids(addTabToGroup(base.tabs, base.groups, "d", "g", 0).tabs), ["a", "d", "b", "c"]);
    assert.deepEqual(ids(addTabToGroup(base.tabs, base.groups, "d", "g", 1).tabs), ["a", "b", "d", "c"]);
    assert.deepEqual(ids(addTabToGroup(base.tabs, base.groups, "a", "g", 99).tabs), ["b", "c", "a", "d"]);
    // within the group
    assert.deepEqual(ids(addTabToGroup(base.tabs, base.groups, "c", "g", 0).tabs), ["a", "c", "b", "d"]);
});
