// Screenshot masker (PLAN.md 1.2). Main side, uses sharp.
//
// Two steps, both required before a screenshot goes to a model:
//   1. decideScreenshot(page, scan): may this page be screenshotted at all?
//      Fails closed: no when the page is sensitive, when the scan failed or
//      timed out (null), or when the scan raised any fail-closed flag (payment
//      / sign-in frame, uninspectable shadow root, focused canvas, truncated
//      scan). The caller then skips the screenshot and sends the masked text
//      snapshot only.
//   2. maskScreenshot(image, rects, { scale }): draws opaque boxes over every
//      sensitive field (the rects from decideScreenshot).
// Or both at once with prepareScreenshotForModel.
//
// Coordinates: the scan's rects are top-frame viewport CSS px. `scale` is
// image px per CSS px. In agent.ts terms, for a <webview> guest the screenshot
// is resized to w px wide from winW surface px, and surface px = CSS px ×
// zoom, so scale = (w / winW) × wc.getZoomFactor(). For the renderer surface
// (region capture) scale = w / winW and offset = the region's top-left in CSS px.
// Scan right before capture (after extraction) so rects match the frame; the
// padding absorbs small shifts.

import sharp from "sharp";
import type { SensitivityResult } from "./sensitivePage";
import type { CssRect, SensitiveScanResult } from "./pageScan";

// Plain object types rather than discriminated unions: the main tsconfig is not
// strict yet, and boolean-discriminant narrowing needs strictNullChecks.
export type ScreenshotDecision = {
    allowScreenshot: boolean;
    /** Why the screenshot is refused (set when allowScreenshot is false). */
    reason?: string;
    /** Rects to box out, top-frame viewport CSS px (empty when refused). */
    rects: CssRect[];
};

/** Fail-closed decision; see the file comment. */
export function decideScreenshot(page: SensitivityResult | null | undefined, scan: SensitiveScanResult | null | undefined): ScreenshotDecision {
    if (page?.sensitive) return { allowScreenshot: false, reason: `sensitive page (${page.reasons.join("; ")})`, rects: [] };
    if (!scan) return { allowScreenshot: false, reason: "the page could not be scanned for sensitive fields", rects: [] };
    if (scan.failClosed.length) {
        return { allowScreenshot: false, reason: `masking cannot be guaranteed: ${scan.failClosed.map(f => f.detail).join("; ")}`, rects: [] };
    }
    const rects = scan.fields.map(f => f.rect).filter((r): r is CssRect => !!r && r.w > 0 && r.h > 0);
    return { allowScreenshot: true, rects };
}

export type MaskOptions = {
    /** Image px per CSS px. */
    scale: number;
    /** CSS px subtracted from each rect before scaling (the captured region's origin). Default 0,0. */
    offset?: { x: number; y: number };
    /** CSS px added on every side of each rect. Default 6. */
    padding?: number;
};

/**
 * Draws opaque boxes over `rects` and returns a data URL in the input's format
 * (PNG stays PNG; JPEG / WebP become JPEG). With no rects the input is
 * returned unchanged. Throws on an empty or undecodable image: the caller
 * must then drop the screenshot, never send the unmasked one.
 */
export async function maskScreenshot(base64Image: string, rects: readonly CssRect[], options: MaskOptions): Promise<string> {
    const match = /^data:(image\/[\w+.-]+);base64,/.exec(base64Image);
    const raw = base64Image.replace(/^data:image\/[\w+.-]+;base64,/, "");
    if (!raw) throw new Error("maskScreenshot: image is empty");
    if (!rects.length) return base64Image;
    if (!(options.scale > 0) || !Number.isFinite(options.scale)) throw new Error("maskScreenshot: invalid scale");
    const buf = Buffer.from(raw, "base64");
    const meta = await sharp(buf).metadata();
    const W = meta.width ?? 0;
    const H = meta.height ?? 0;
    if (!W || !H) throw new Error("maskScreenshot: image has no size");

    const pad = options.padding ?? 6;
    const ox = options.offset?.x ?? 0;
    const oy = options.offset?.y ?? 0;
    let boxes = "";
    for (const r of rects) {
        const x0 = Math.max(0, Math.floor((r.x - ox - pad) * options.scale));
        const y0 = Math.max(0, Math.floor((r.y - oy - pad) * options.scale));
        const x1 = Math.min(W, Math.ceil((r.x - ox + r.w + pad) * options.scale));
        const y1 = Math.min(H, Math.ceil((r.y - oy + r.h + pad) * options.scale));
        if (x1 <= x0 || y1 <= y0) continue;
        boxes += `<rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" fill="#3a3a3a"/>`;
        // A short tag so the model knows the box is deliberate, when there is room for it.
        if (x1 - x0 >= 60 && y1 - y0 >= 14) {
            const fs = Math.min(12, Math.floor((y1 - y0) * 0.6));
            boxes += `<text x="${x0 + 4}" y="${y0 + (y1 - y0) / 2 + fs / 3}" font-size="${fs}" font-family="Arial, sans-serif" fill="#d0d0d0">masked</text>`;
        }
    }
    if (!boxes) return base64Image;
    const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${boxes}</svg>`;
    const isPng = (match?.[1] ?? "image/png") === "image/png";
    const pipeline = sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]);
    const out = isPng ? await pipeline.png().toBuffer() : await pipeline.jpeg({ quality: 85 }).toBuffer();
    return `data:${isPng ? "image/png" : "image/jpeg"};base64,${out.toString("base64")}`;
}

export type PreparedScreenshot = {
    ok: boolean;
    /** The masked image (set when ok). */
    base64?: string;
    /** Why no screenshot may be sent (set when not ok). */
    reason?: string;
    maskedRects: number;
};

/**
 * decideScreenshot + maskScreenshot. On { ok: false } send no screenshot this
 * step (use the masked text snapshot) and tell the model why, e.g.
 * "No screenshot: sensitive page; working from the text snapshot".
 */
export async function prepareScreenshotForModel(
    base64Image: string,
    page: SensitivityResult | null | undefined,
    scan: SensitiveScanResult | null | undefined,
    options: MaskOptions,
): Promise<PreparedScreenshot> {
    const decision = decideScreenshot(page, scan);
    if (!decision.allowScreenshot) return { ok: false, reason: decision.reason ?? "refused", maskedRects: 0 };
    try {
        const base64 = await maskScreenshot(base64Image, decision.rects, options);
        return { ok: true, base64, maskedRects: decision.rects.length };
    } catch (e) {
        return { ok: false, reason: `masking failed (${e instanceof Error ? e.message : String(e)})`, maskedRects: 0 };
    }
}
