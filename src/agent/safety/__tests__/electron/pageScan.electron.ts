// Runs the in-page sensitive-field scan against real DOM in a hidden Electron
// window. Started by `npm test` as `electron dist-test/.../pageScan.electron.js`
// (not a node:test file: it needs Electron's main process). Fixture pages are
// served by an https handler on a private in-memory session, so "cross-origin"
// and "js.stripe.com" frames work offline. Exits 0 when all checks pass.
import { app, BrowserWindow, session } from "electron";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSensitiveScanScript, type LabelScanResult, type SensitiveScanResult } from "../../pageScan";
import { assessScannedPage } from "../../index";
import { decideScreenshot } from "../../screenshotMasker";

// Never share the real app's profile (package name "indus-browser").
app.setPath("userData", mkdtempSync(join(tmpdir(), "indus-safety-test-")));

// The guest preload's hooks, inlined (guestPreload.ts records closed shadow roots like this).
const HOOKS = `<script>
  (() => {
    const shadowRoots = new WeakMap();
    const orig = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) { const r = orig.call(this, init); shadowRoots.set(this, r); return r; };
    Object.defineProperty(window, "__indusAgentHooks", { value: { listened: new WeakSet(), shadowRoots }, enumerable: false });
  })();
</script>`;

const STYLE = `<style>body{margin:0;font:14px sans-serif} input{display:block;width:200px;height:24px;margin:4px} iframe{border:0;display:block}</style>`;

const PAGES: Record<string, string> = {
    "shop.test/login": `<!doctype html><html><head>${HOOKS}<title>Sign in</title>${STYLE}</head><body>
        <h1>Sign in</h1>
        <input type="email" id="email" name="email" value="alice@example.com">
        <input type="password" id="pw" value="hunter2">
        <label for="card" id="cardlabel">Card number</label><input id="card" value="4111 1111 1111 1111">
        <input id="code" autocomplete="one-time-code">
        <input name="pincode" value="560001">
        <input name="cvv" style="display:none" value="123">
        <div id="open"></div>
        <div id="closed"></div>
        <iframe id="same" style="position:absolute;left:300px;top:50px;width:260px;height:80px" srcdoc='<body style="margin:0"><input name="card_number" style="display:block;width:200px;height:24px;margin:10px"></body>'></iframe>
        <script>
            document.getElementById("open").attachShadow({ mode: "open" }).innerHTML = '<input name="otp">';
            document.getElementById("closed").attachShadow({ mode: "closed" }).innerHTML = '<input type="password" name="secret">';
            window.__indusAgentEls = [document.getElementById("email"), document.getElementById("cardlabel"), document.getElementById("pw")];
        </script>
    </body></html>`,
    "shop.test/frames": `<!doctype html><html><head>${HOOKS}<title>Product</title>${STYLE}</head><body>
        <iframe src="https://js.stripe.com/v3/elements-inner" style="width:300px;height:60px"></iframe>
        <iframe src="https://widgets.test/embed" title="Secure card payment" style="width:300px;height:60px"></iframe>
        <iframe src="https://video.test/embed" title="Product video" style="width:300px;height:150px"></iframe>
        <iframe src="https://js.stripe.com/v3/hidden" style="display:none"></iframe>
    </body></html>`,
    "shop.test/nohooks": `<!doctype html><html><head><title>Widget</title>${STYLE}</head><body>
        <fancy-field style="display:block;width:200px;height:30px"></fancy-field>
        <canvas id="cv" tabindex="0" width="300" height="100"></canvas>
        <script>
            customElements.define("fancy-field", class extends HTMLElement {
                static formAssociated = true;
                constructor() { super(); this.attachShadow({ mode: "closed" }).innerHTML = '<input>'; }
            });
            document.getElementById("cv").focus();
        </script>
    </body></html>`,
    "shop.test/plain": `<!doctype html><html><head>${HOOKS}<title>Best headphones 2026</title>${STYLE}</head><body>
        <h1>Our picks</h1><p>Card games and passwords are discussed here. Order #403-1234567-1234567.</p>
        <iframe src="https://video.test/embed" title="Review video" style="width:300px;height:150px"></iframe>
    </body></html>`,
};

const failures: string[] = [];
let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
    try {
        await fn();
        passed++;
        console.log(`  ok  ${name}`);
    } catch (e) {
        failures.push(name);
        console.log(`  FAIL ${name}\n${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
}

async function main() {
    await app.whenReady();
    const ses = session.fromPartition("indus-safety-test");
    ses.protocol.handle("https", (req) => {
        const u = new URL(req.url);
        const body = PAGES[u.host + u.pathname] ?? `<!doctype html><body style="margin:0"><input name="cardnumber" autocomplete="cc-number"></body>`;
        return new Response(body, { headers: { "content-type": "text/html" } });
    });
    const win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { partition: "indus-safety-test", sandbox: true, contextIsolation: true } });
    const load = async (path: string) => {
        await win.loadURL(`https://${path}`);
        await new Promise(r => setTimeout(r, 150)); // let srcdoc frames and scripts settle
    };
    const scan = async () => (await win.webContents.mainFrame.executeJavaScript(buildSensitiveScanScript())) as SensitiveScanResult;

    console.log("pageScan (Electron):");

    await load("shop.test/login");
    const login = await scan();
    await check("login: finds password, card, OTP fields incl. open/closed shadow and same-origin iframe", () => {
        assert.equal(login.mode, "page");
        assert.equal(login.hooksAvailable, true);
        const kinds = login.fields.map(f => f.kind).sort();
        assert.deepEqual(kinds, ["card_cvc", "card_number", "card_number", "otp", "otp", "password", "password"]);
        assert.equal(login.signals.passwordFields, 2);
        assert.equal(login.signals.cardFields, 2); // the hidden CVV doesn't count
        assert.equal(login.signals.otpFields, 2);
        assert.ok(login.signals.formFields >= 7);
        assert.deepEqual(login.failClosed, []);
        assert.ok(login.headings.includes("Sign in"));
    });
    await check("login: postal pincode and email are not sensitive; hidden CVV has no rect", () => {
        assert.ok(!login.fields.some(f => /pincode|email/.test(f.hint)));
        const cvv = login.fields.find(f => f.kind === "card_cvc");
        assert.ok(cvv && cvv.rect === null && cvv.hasValue);
    });
    await check("login: labeled indices (direct and via <label>)", () => {
        const pw = login.fields.find(f => f.kind === "password" && f.hint.includes("pw"));
        assert.equal(pw?.labeledIndex, 2);
        const card = login.fields.find(f => f.kind === "card_number" && f.frameDepth === 0);
        assert.equal(card?.labeledIndex, 1);
        assert.equal(card?.hasValue, true);
    });
    await check("login: same-origin iframe field rect is offset into top-frame px", () => {
        const inner = login.fields.find(f => f.frameDepth === 1);
        assert.ok(inner?.rect, "iframe field visible");
        assert.ok(Math.abs(inner!.rect!.x - 310) <= 2 && Math.abs(inner!.rect!.y - 60) <= 2, JSON.stringify(inner!.rect));
        assert.ok(inner!.rect!.w >= 200 && inner!.rect!.w <= 210, JSON.stringify(inner!.rect)); // 200 content box + UA padding/border
    });
    await check("login: page is sensitive and the screenshot is refused", () => {
        const page = assessScannedPage(login, "https://shop.test/login");
        assert.ok(page.sensitive);
        assert.equal(decideScreenshot(page, login).allowScreenshot, false);
    });
    await check("labels mode: reports sensitive labeled indices", async () => {
        const r = (await win.webContents.mainFrame.executeJavaScript(buildSensitiveScanScript({ mode: "labels" }))) as LabelScanResult;
        assert.equal(r.mode, "labels");
        assert.deepEqual(r.sensitive.map(s => [s.index, s.kind]), [[1, "card_number"], [2, "password"]]);
    });

    await load("shop.test/frames");
    const frames = await scan();
    await check("frames: payment provider and hinted cross-origin frames fail closed; ordinary and hidden ones don't", () => {
        const flags = frames.failClosed.map(f => f.flag).sort();
        assert.deepEqual(flags, ["payment_frame", "sensitive_frame"]);
        assert.equal(frames.crossOriginFrames.length, 3);
        assert.equal(frames.signals.providerFrames, 1);
        const video = frames.crossOriginFrames.find(f => f.host === "video.test");
        assert.ok(video && !video.provider && !video.hinted);
        assert.equal(decideScreenshot(assessScannedPage(frames, "https://shop.test/frames"), frames).allowScreenshot, false);
    });

    await load("shop.test/nohooks");
    const nohooks = await scan();
    await check("no hooks: closed form-associated custom element and focused canvas fail closed", () => {
        assert.equal(nohooks.hooksAvailable, false);
        const flags = nohooks.failClosed.map(f => f.flag).sort();
        assert.deepEqual(flags, ["closed_shadow", "sensitive_canvas"]);
        assert.equal(nohooks.canvases, 1);
    });

    await load("shop.test/plain");
    const plain = await scan();
    await check("plain page: nothing to mask, screenshot allowed", () => {
        assert.deepEqual(plain.fields, []);
        assert.deepEqual(plain.failClosed, []);
        assert.equal(plain.signals.formFields, 0);
        const page = assessScannedPage(plain, "https://shop.test/plain");
        assert.equal(page.sensitive, false, page.reasons.join("; "));
        const d = decideScreenshot(page, plain);
        assert.ok(d.allowScreenshot && d.rects.length === 0);
    });

    await check("custom hooks accessor is used", async () => {
        await load("shop.test/login");
        const r = (await win.webContents.mainFrame.executeJavaScript(buildSensitiveScanScript({ hooksAccessor: "(w) => null" }))) as SensitiveScanResult;
        assert.equal(r.hooksAvailable, false);
        // Without the hooks the closed shadow root's password field is invisible to the scan.
        assert.equal(r.signals.passwordFields, 1);
    });

    console.log(`pageScan (Electron): ${passed} passed, ${failures.length} failed`);
    win.destroy();
    app.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    app.exit(1);
});
