// Pure checks on the page scan. The scan itself runs against real DOM in
// electron/pageScan.electron.ts (a hidden Electron window), run by `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { buildSensitiveScanScript, sensitiveScanInPage, sensitiveLabelsFor, scanPageForSensitiveData, type ScriptTarget } from "../pageScan";

test("the built script parses and embeds the options", () => {
    const script = buildSensitiveScanScript();
    assert.doesNotThrow(() => new vm.Script(script));
    assert.ok(script.includes("stripe.com"));
    assert.ok(script.includes("__indusAgentHooks"));
    const custom = buildSensitiveScanScript({ hooksAccessor: "(w) => w.__getIndusHooks && w.__getIndusHooks()" });
    assert.ok(custom.includes("__getIndusHooks"));
});

test("the in-page function is self-contained (runs in an empty context)", () => {
    // labels mode with no stored elements touches only `window`; any reference to a
    // module-level identifier would throw a ReferenceError inside the fresh context.
    const ctx = vm.createContext({ window: {} });
    const result = vm.runInContext(buildSensitiveScanScript({ mode: "labels" }), ctx);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { mode: "labels", sensitive: [] });
    // The function's source mentions no import binding.
    const src = sensitiveScanInPage.toString();
    assert.ok(!/keywords_1|sensitivePage_1|require\(/.test(src), "scan references module code");
});

test("scanPageForSensitiveData fails closed (null) on errors, timeouts and garbage", async () => {
    const throws: ScriptTarget = { executeJavaScript: () => Promise.reject(new Error("navigated")) };
    const hangs: ScriptTarget = { executeJavaScript: () => new Promise(() => {}) };
    const garbage: ScriptTarget = { executeJavaScript: () => Promise.resolve({ mode: "error", error: "x" }) };
    assert.equal(await scanPageForSensitiveData(throws), null);
    assert.equal(await scanPageForSensitiveData(hangs, { timeoutMs: 30 }), null);
    assert.equal(await scanPageForSensitiveData(garbage), null);
});

test("sensitiveLabelsFor maps frame indices back to labels", async () => {
    const frameA: ScriptTarget = { executeJavaScript: async () => ({ mode: "labels", sensitive: [{ index: 1, kind: "password" }] }) };
    const frameB: ScriptTarget = { executeJavaScript: async () => ({ mode: "labels", sensitive: [{ index: 0, kind: "card_number" }] }) };
    const broken: ScriptTarget = { executeJavaScript: async () => { throw new Error("gone"); } };
    const labels = new Map([
        ["1", { frame: frameA, index: 0 }],
        ["2", { frame: frameA, index: 1 }],
        ["3", { frame: frameB, index: 0 }],
        ["4", { frame: broken, index: 0 }],
    ]);
    const out = await sensitiveLabelsFor(labels);
    assert.deepEqual([...out].sort(), [["2", "password"], ["3", "card_number"]]);
});
