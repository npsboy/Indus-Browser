import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { decideScreenshot, maskScreenshot, prepareScreenshotForModel } from "../screenshotMasker";
import type { SensitiveScanResult } from "../pageScan";
import { detectSensitivePage } from "../sensitivePage";

function scan(overrides: Partial<SensitiveScanResult> = {}): SensitiveScanResult {
    return {
        mode: "page", url: "https://example.com/", title: "", headings: [], viewport: { w: 400, h: 300 },
        hooksAvailable: true, fields: [], crossOriginFrames: [], canvases: 0, uninspectableHosts: 0, failClosed: [], nodes: 10,
        signals: { passwordFields: 0, cardFields: 0, otpFields: 0, pinFields: 0, formFields: 0, providerFrames: 0 },
        ...overrides,
    };
}

async function whiteImage(w: number, h: number, format: "png" | "jpeg" = "png"): Promise<string> {
    const img = sharp({ create: { width: w, height: h, channels: 3, background: { r: 255, g: 255, b: 255 } } });
    const buf = format === "png" ? await img.png().toBuffer() : await img.jpeg().toBuffer();
    return `data:image/${format};base64,${buf.toString("base64")}`;
}

async function pixel(dataUrl: string, x: number, y: number): Promise<number[]> {
    const buf = Buffer.from(dataUrl.replace(/^data:image\/\w+;base64,/, ""), "base64");
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
}

const plain = detectSensitivePage({ url: "https://example.com/" });

test("decideScreenshot fails closed", () => {
    assert.equal(decideScreenshot(plain, null).allowScreenshot, false);
    assert.equal(decideScreenshot(detectSensitivePage({ url: "https://example.com/checkout" }), scan()).allowScreenshot, false);
    const flagged = decideScreenshot(plain, scan({ failClosed: [{ flag: "payment_frame", detail: "cross-origin frame from js.stripe.com" }] }));
    assert.equal(flagged.allowScreenshot, false);
    assert.ok(flagged.reason?.includes("stripe"));
    const ok = decideScreenshot(plain, scan({
        fields: [
            { kind: "otp", rect: { x: 10, y: 10, w: 50, h: 20 }, hasValue: true, labeledIndex: null, frameDepth: 0, hint: "input" },
            { kind: "pin", rect: null, hasValue: false, labeledIndex: null, frameDepth: 0, hint: "input" },
        ],
    }));
    assert.ok(ok.allowScreenshot);
    assert.equal(ok.rects.length, 1);
});

test("maskScreenshot draws opaque boxes at the scaled rects", async () => {
    const img = await whiteImage(200, 100);
    // CSS rect (20,10,30x10) at scale 2 with 0 padding → image px (40,20)-(100,40).
    const out = await maskScreenshot(img, [{ x: 20, y: 10, w: 30, h: 10 }], { scale: 2, padding: 0 });
    assert.ok(out.startsWith("data:image/png;base64,"));
    const inside = await pixel(out, 45, 25);
    assert.ok(inside.every(c => c < 100), `inside ${inside}`);
    assert.deepEqual(await pixel(out, 150, 80), [255, 255, 255]);
    assert.deepEqual(await pixel(out, 39, 25), [255, 255, 255]);
});

test("maskScreenshot honours offset and padding, clamps to the image, keeps JPEG", async () => {
    const img = await whiteImage(100, 100, "jpeg");
    const out = await maskScreenshot(img, [{ x: 100, y: 100, w: 500, h: 500 }], { scale: 1, offset: { x: 90, y: 90 }, padding: 5 });
    assert.ok(out.startsWith("data:image/jpeg;base64,"));
    assert.ok((await pixel(out, 6, 6)).every(c => c < 100)); // padded box starts at 5,5
    assert.ok((await pixel(out, 99, 99)).every(c => c < 100));
    assert.ok((await pixel(out, 2, 2)).every(c => c > 200));
});

test("maskScreenshot with no rects returns the input; bad input throws", async () => {
    const img = await whiteImage(10, 10);
    assert.equal(await maskScreenshot(img, [], { scale: 1 }), img);
    await assert.rejects(() => maskScreenshot("data:image/png;base64,", [{ x: 0, y: 0, w: 1, h: 1 }], { scale: 1 }));
    await assert.rejects(() => maskScreenshot("data:image/png;base64,AAAA", [{ x: 0, y: 0, w: 1, h: 1 }], { scale: 1 }));
});

test("prepareScreenshotForModel", async () => {
    const img = await whiteImage(50, 50);
    const refused = await prepareScreenshotForModel(img, plain, null, { scale: 1 });
    assert.equal(refused.ok, false);
    const masked = await prepareScreenshotForModel(img, plain, scan({
        fields: [{ kind: "password", rect: { x: 0, y: 0, w: 10, h: 10 }, hasValue: true, labeledIndex: 0, frameDepth: 0, hint: "input[type=password]" }],
    }), { scale: 1, padding: 0 });
    assert.ok(masked.ok);
    assert.ok((await pixel(masked.base64 ?? "", 5, 5)).every(c => c < 100));
    // Undecodable image: refused, never passed through unmasked.
    const broken = await prepareScreenshotForModel("data:image/png;base64,AAAA", plain, scan({
        fields: [{ kind: "password", rect: { x: 0, y: 0, w: 10, h: 10 }, hasValue: true, labeledIndex: 0, frameDepth: 0, hint: "" }],
    }), { scale: 1 });
    assert.equal(broken.ok, false);
});
