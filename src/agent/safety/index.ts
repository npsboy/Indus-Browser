// Safety: the shared sensitive-data masker and the sensitive page / action
// detector (PLAN.md 1.2, 1.5, Terminology). Nothing here is wired into the app
// yet; this is the API the agent, the screenshot path and the chat `read_page`
// tool use.
//
// ── Page sensitivity ────────────────────────────────────────────────────────
//   detectSensitivePage({ url, title?, headings?, signals? }) → { sensitive, reasons, categories }
//       URL-only is fine before a scan; pass the scan's title / headings / signals
//       for the full answer (assessScannedPage does that for you).
//   classifySensitiveUrl(url)            → same shape, host + path rules only (navigation targets).
//   assessScannedPage(scan, fallbackUrl) → detectSensitivePage using a page scan.
//
// ── Page scan (runs in the page) ────────────────────────────────────────────
//   scanPageForSensitiveData(wc.mainFrame) → SensitiveScanResult | null
//       Sensitive field rects (CSS px), signals, title / headings, fail-closed flags.
//       null = scan failed: treat as unmaskable.
//   sensitiveLabelsFor(labelMap)           → Map<label, fieldKind>
//       Which labels of the labeler's latest extraction are password / card / OTP /
//       PIN fields, so their values are masked in the text snapshot.
//   buildSensitiveScanScript(opts)         → script string, if you run it yourself.
//       opts.hooksAccessor: JS source `(win) => hooks`; change it when 1.3 moves
//       the hooks under a Symbol.
//
// ── Text masking (always on) ────────────────────────────────────────────────
//   maskSensitiveText(text)                    → card numbers, CVV, OTP, PIN, inline passwords masked.
//   maskElementDescriptions(elements, kinds?)  → labeler elements with values of sensitive fields masked.
//   maskElementDescription(desc, kind?) / maskFieldValue(value, kind?)
//
// ── Screenshots (fail closed) ───────────────────────────────────────────────
//   prepareScreenshotForModel(image, page, scan, { scale, offset? })
//       → { ok: true, base64 } (fields boxed out) | { ok: false, reason } (send no screenshot).
//   decideScreenshot(page, scan) / maskScreenshot(image, rects, opts): the two halves.
//
// ── Approval mode gate ──────────────────────────────────────────────────────
//   approvalNeeded(mode, { tool, target?, key?, text?, currentUrl?, destinationUrl?, risk?, incognito?, page? })
//       → { needed, reasons, alwaysOn, classification }
//   pageShareApprovalNeeded(mode, { url, incognito?, page? })  → chat read_page rule.
//   classifySensitiveAction(ctx, page?) → { sensitive, severity, reasons, categories }
//   isStateChangingAction(ctx), parseApprovalMode(value), DEFAULT_APPROVAL_MODE.
//
// ── How the caller uses it ──────────────────────────────────────────────────
// Agent, every observation (DOM snapshot or screenshot):
//   const scan = await scanPageForSensitiveData(wc.mainFrame);          // right after extraction
//   const page = assessScannedPage(scan, wc.getURL());
//   const kinds = await sensitiveLabelsFor(extraction.labels);
//   elements = maskElementDescriptions(extraction.elements, kinds);
//   domText = maskSensitiveText(formatDomSnapshot(elements, blocks));
//   const shot = await prepareScreenshotForModel(raw, page, scan, { scale });
//   if (!shot.ok) → no screenshot this step; note shot.reason to the model.
// Agent, before every command (the single execution point):
//   const d = approvalNeeded(mode, { tool, target, key, text, currentUrl, destinationUrl, risk, incognito, page });
//   if (d.needed) → pause, show Allow/Deny with d.reasons; Deny → tool result "denied by the user: ...".
// Chat read_page:
//   const d = pageShareApprovalNeeded(mode, { url, incognito, page });
//   text = maskSensitiveText(pageText), returned as untrusted data.
// During a user takeover, take no screenshots or snapshots at all (PLAN.md 1.2).

import { detectSensitivePage, type SensitivityResult } from "./sensitivePage";
import type { SensitiveScanResult } from "./pageScan";

export * from "./sensitivePage";
export * from "./sensitiveAction";
export * from "./textMasker";
export * from "./pageScan";
export * from "./screenshotMasker";
export type { SensitiveFieldKind } from "./keywords";

/**
 * detectSensitivePage with a page scan's title, headings and signals. With no
 * scan (it failed), falls back to the URL alone; the screenshot is still
 * refused by decideScreenshot in that case.
 */
export function assessScannedPage(scan: SensitiveScanResult | null | undefined, fallbackUrl: string): SensitivityResult {
    if (!scan) return detectSensitivePage({ url: fallbackUrl });
    return detectSensitivePage({ url: scan.url || fallbackUrl, title: scan.title, headings: scan.headings, signals: scan.signals });
}
