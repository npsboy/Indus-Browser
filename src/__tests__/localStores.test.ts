import { test } from "node:test";
import assert from "node:assert/strict";
import { ListStore, memoryPromptSection, parseBookmark, parseDownload, parseMemoryNote } from "../localStores";

const memory = () => new ListStore({ file: null, cap: 3, parse: parseMemoryNote });

test("ListStore: newest first, capped, update and remove", () => {
    const store = memory();
    for (const n of ["a", "b", "c", "d"]) store.add({ id: n, text: n, createdAt: 1 });
    assert.deepEqual(store.list().map((x) => x.id), ["d", "c", "b"]);
    assert.equal(store.update("c", { text: "changed" })?.text, "changed");
    assert.equal(store.update("zzz", { text: "x" }), null);
    assert.equal(store.remove("d"), true);
    assert.equal(store.remove("d"), false);
    assert.equal(store.removeWhere((x) => x.id === "b"), 1);
    store.clear();
    assert.equal(store.list().length, 0);
});

test("parsers drop malformed items and fix download states", () => {
    assert.equal(parseBookmark({ id: "1" }), null);
    assert.equal(parseBookmark({ id: "1", url: "https://a.test" })?.title, "https://a.test");
    assert.equal(parseMemoryNote({ id: "1", text: "   " }), null);
    assert.equal(parseDownload({ id: "1", filename: "f.zip", state: "progressing" })?.state, "interrupted");
    assert.equal(parseDownload({ id: "1", filename: "f.zip", state: "completed" })?.state, "completed");
});

test("memoryPromptSection is empty without notes and lists them otherwise", () => {
    assert.equal(memoryPromptSection([]), "");
    const section = memoryPromptSection([{ id: "1", text: "Is vegetarian", createdAt: 1 }]);
    assert.match(section, /- Is vegetarian/);
});
