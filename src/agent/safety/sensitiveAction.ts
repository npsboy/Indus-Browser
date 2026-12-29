// Sensitive-action classifier and the Approval mode rules (PLAN.md 1.2, 1.5,
// Terminology). Pure TS.
//
// Approval mode (the user setting; one of "strict" | "balanced" | "autonomous"):
//   - Strict:     every state-changing action asks (click, type/fill, select,
//                 Enter/submit keys, navigation, new/close/reload tab, the DOM
//                 manipulation tools). Read-only tools (scroll, wait, notes,
//                 view/screenshot, read_page, tips, final answer) never ask.
//   - Balanced:   only sensitive actions ask (see classifySensitiveAction).
//   - Autonomous: routine actions never ask.
// Always-on, in every mode (Autonomous included):
//   - incognito tab: every state-changing action asks;
//   - sensitive page / site (detectSensitivePage), or a navigation whose
//     destination is a sensitive URL: every state-changing action asks;
//   - "critical" sensitive actions ask even off a sensitive page: completing a
//     payment / purchase, moving money, deleting or closing an account,
//     changing account security, and typing into a password / card / PIN / OTP
//     field. Decision: these are the irreversible actions the gate exists for
//     (prompt injection driving a purchase from a product page), so they are
//     treated like a sensitive page. Everything else the classifier flags
//     (sending a message, deleting an item, subscribing, a generic "Confirm",
//     the model's own `risk` flag) is "elevated": it asks in Balanced and
//     Strict only.
//
// Sharing page content with the chat model (`read_page`, 1.5) has its own rule:
// pageShareApprovalNeeded.

import { normalizeWords, classifySensitiveUrl, parseWebUrl, type SensitivityResult } from "./sensitivePage";
import { AUTOCOMPLETE_KINDS, FIELD_KIND_PATTERNS, type SensitiveFieldKind } from "./keywords";

export type ApprovalMode = "strict" | "balanced" | "autonomous";
export const APPROVAL_MODES: readonly ApprovalMode[] = ["strict", "balanced", "autonomous"];
/** Default Approval mode (decided per PLAN.md open item: Balanced). */
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "balanced";

export function parseApprovalMode(value: unknown, fallback: ApprovalMode = DEFAULT_APPROVAL_MODE): ApprovalMode {
    const v = String(value ?? "").trim().toLowerCase();
    return (APPROVAL_MODES as readonly string[]).includes(v) ? (v as ApprovalMode) : fallback;
}

/** How severe a flagged action is. "critical" asks in every mode; "elevated" in Balanced and Strict. */
export type ActionSeverity = "none" | "elevated" | "critical";

export type ActionCategory =
    | "payment"
    | "money transfer"
    | "account deletion"
    | "account security"
    | "credential entry"
    | "destructive"
    | "communication"
    | "subscription"
    | "confirmation"
    | "submission"
    | "sensitive destination"
    | "sensitive page"
    | "model risk";

/** The element an action targets, as far as it is known. All optional. */
export type ActionTarget = {
    /** The labeler's description, e.g. `button "Place your order"` or `input[type=password] "Password"`. */
    description?: string;
    /** Visible text / aria-label / title. */
    text?: string;
    tag?: string;
    role?: string;
    /** input type attribute (password, email, submit, ...). */
    inputType?: string;
    autocomplete?: string;
    name?: string;
    id?: string;
    placeholder?: string;
    /** Sensitive field kind already known (e.g. from the page scan). */
    fieldKind?: SensitiveFieldKind;
    /** The element is (inside) a form that has password / card fields (from the page scan). */
    formHasSensitiveFields?: boolean;
};

export type ActionContext = {
    /**
     * Tool / command name. Agent tool names (click, type, fill, select_option,
     * keypress, navigate, scroll, wait, ...) and the tool registry's command types
     * ("agent:click", ...) are both accepted; "submit" and "dom_manipulation"
     * are accepted as generic kinds. Unknown names count as state-changing.
     */
    tool: string;
    target?: ActionTarget;
    /** Key for keypress (Enter, Tab, ...). */
    key?: string;
    /** fill / type: true when the action also presses Enter. */
    pressEnter?: boolean;
    /** Text that fill / type will enter. Only inspected for card numbers (never logged). */
    text?: string;
    /** URL of the page the action runs on. */
    currentUrl?: string;
    /** navigate / new tab: where it goes. */
    destinationUrl?: string;
    /** Optional model-supplied risk flag: true / "high" / "sensitive" / "irreversible" flag it; false / "low" / "none" don't. */
    risk?: boolean | string | null;
};

export type ActionClassification = {
    sensitive: boolean;
    severity: ActionSeverity;
    reasons: string[];
    categories: ActionCategory[];
};

// ── Tool kinds ───────────────────────────────────────────────────────────────

const READ_ONLY_TOOLS = new Set([
    "scroll", "wait", "warn", "write_notes", "read_notes", "notes", "read_page", "get_tips", "get_context",
    "change_step_delay", "final_answer", "request_screenshot", "screenshot", "view", "set_mode", "plan",
    "hover", "find", "extract", "invalid",
]);
const NAVIGATION_TOOLS = new Set(["navigate", "new_tab", "new-tab", "open_tab", "go_back", "back", "go_forward", "forward"]);
const TEXT_ENTRY_TOOLS = new Set(["type", "fill", "dom_manipulation", "set_value"]);
/** Keys that only move focus / the view or close a popup. Everything else may act. */
const NAVIGATION_KEYS = new Set([
    "tab", "shift+tab", "arrowup", "arrowdown", "arrowleft", "arrowright", "up", "down", "left", "right",
    "pageup", "pagedown", "home", "end", "escape", "esc",
]);
const SUBMIT_KEYS = new Set(["enter", "return", "numpadenter", "ctrl+enter", "control+enter", "meta+enter", "cmd+enter"]);

/** "agent:click" → "click"; "new-tab" → "new_tab". */
export function normalizeToolName(tool: string): string {
    return String(tool ?? "").trim().toLowerCase().replace(/^agent:/, "").replace(/-/g, "_");
}

function normalizeKey(key: string | undefined): string {
    return String(key ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

/** True when the action can change state on a page or in the browser (what Strict mode asks for). */
export function isStateChangingAction(ctx: Pick<ActionContext, "tool" | "key" | "pressEnter">): boolean {
    const tool = normalizeToolName(ctx.tool);
    if (READ_ONLY_TOOLS.has(tool)) return false;
    if (tool === "keypress" || tool === "key" || tool === "press") {
        const key = normalizeKey(ctx.key);
        return !NAVIGATION_KEYS.has(key);
    }
    return true; // click, type, fill, select_option, navigate, tabs, submit, dom_manipulation, unknown
}

// ── Word lists ───────────────────────────────────────────────────────────────
//
// Matched on normalized element text (normalizeWords). Each entry: pattern,
// category, severity. Decisions on false positives:
//   - "send": flagged (sends a message / money on the user's behalf), except
//     "send feedback", "send (verification|login) code / OTP / link", "resend":
//     these are part of sign-in flows or harmless.
//   - "remove": only "remove account / payment method / card / device / member";
//     "Remove from cart" is reversible and routine.
//   - "submit": only "submit order / payment / application / claim / return";
//     a bare "Submit" is flagged only when its form holds password / card
//     fields or the page is sensitive (search and filter forms are routine).
//   - "order": only order-placing phrases; "Your orders", "Sort order" are not.
//   - "buy", "pay": whole words, so "Buying guide", "PayPal" alone, "Payment
//     methods" (a link) are not flagged; "Pay with PayPal", "Buy now" are.
//   - "checkout" / "proceed to checkout": flagged elevated (it leads to the
//     payment step; the checkout page itself is then a sensitive page).
//   - "delete": any delete is flagged elevated (irreversible); account deletion is critical.
type WordRule = readonly [RegExp, ActionCategory, Exclude<ActionSeverity, "none">];

const ACTION_WORD_RULES: readonly WordRule[] = [
    // Payment / purchase (critical)
    [/\b(place (your |my )?order|order now|complete (your |my )?(order|purchase|payment|booking)|confirm (and pay|order|purchase|payment|booking)|submit (order|payment)|make (a )?payment|pay now|pay (securely|with|using|by|via|online|bill|bills|\d)|^pay\b|\bpay$|buy now|^buy\b|\bbuy$|buy (it|this|again now)|purchase (now|it|this|for)|^purchase$|complete checkout|start (my |your )?(free )?(trial|subscription|membership)|book now|reserve now|rent now|donate|tip \d|add funds|top ?up|recharge now|upgrade (now|plan|to)|renew( now| subscription)?)\b/, "payment", "critical"],
    // Money transfer (critical)
    [/\b(send money|^transfer$|transfer (money|funds|now|to)|wire (money|transfer)|^withdraw$|withdraw (funds|money|now|cash)|send payment|request money|add (payee|beneficiary)|pay (contact|beneficiary|payee))\b/, "money transfer", "critical"],
    // Account deletion / security (critical)
    [/\b((delete|close|deactivate|terminate|erase|remove) (my |your |this )?account|delete (my |your )?profile|permanently delete)\b/, "account deletion", "critical"],
    [/\b(change|reset|update|set|remove) (my |your |the )?(password|passcode|pin|email address|phone number|recovery (email|phone))\b|\b(turn (off|on)|disable|enable|remove) (2 ?fa|(two|2) ?factor( authentication)?|(two|2) ?step( verification)?|mfa|passkeys?|authenticator)\b|\b(sign|log) out (of )?(all|every|other) (devices|sessions)\b|\b(generate|create|revoke|regenerate) (new )?(api key|token|access token|app password|recovery codes)\b|\b(remove|forget) (this )?(device|passkey|payment method|card|bank account)\b/, "account security", "critical"],
    // Elevated
    [/\b(proceed to (checkout|payment)|go to checkout|^check ?out$|checkout|continue to (payment|checkout))\b/, "payment", "elevated"],
    [/\b(delete|remove (member|user|collaborator|repository|repo)|discard (all|changes)|empty (trash|bin)|wipe|erase|clear (all )?(history|data))\b/, "destructive", "elevated"],
    [/\b(cancel (my |your |the )?(order|subscription|membership|plan|booking|reservation)|unsubscribe|subscribe|^join$|join now|sign me up)\b/, "subscription", "elevated"],
    [/\b(send|send message|send email|send invite|reply all|post (comment|reply|now|it|review)|^post$|publish|tweet|share publicly|submit (application|claim|return|request|review|form)|apply now|sign (and submit|document|contract)|accept (offer|invitation|terms))\b/, "communication", "elevated"],
    [/\b(confirm|yes,? (delete|remove|cancel|continue|proceed|i'?m sure)|i agree|agree (and|&) continue|authorize|approve|grant (access|permission)|allow access)\b/, "confirmation", "elevated"],
];

/** Exceptions checked before the word rules: harmless phrases that contain a flagged word. */
const ACTION_WORD_EXCEPTIONS: readonly RegExp[] = [
    /\b(send|give|leave|submit) (us )?(feedback|a feedback)\b/,
    /\b(re)?send (me )?(a |the )?(new )?(verification |login |sign in |security |one time )?(code|otp|link|email|sms|text)\b/,
    /\bresend\b/,
    /\bcancel( (search|filter|filters|edit|editing|upload|changes))?$/,
    /\bconfirm (your )?(email|location|age|address|selection|choice|cookie|cookies)\b/,
    /\bdelete (filter|filters|search|query|draft|text|selection)\b/,
];

/** Pages whose plain "Submit" / "Continue" is sensitive: checkout, payment, login, security. */
const SUBMIT_WORDS_RE = /\b(submit|continue|next|save|save changes|done|ok|apply|update|verify|sign in|log in|login)\b/;

// ── Field kind ───────────────────────────────────────────────────────────────

let FIELD_RES: Array<[RegExp, SensitiveFieldKind]> | null = null;
function fieldRes(): Array<[RegExp, SensitiveFieldKind]> {
    if (!FIELD_RES) FIELD_RES = FIELD_KIND_PATTERNS.map(([src, kind]) => [new RegExp(src), kind]);
    return FIELD_RES;
}

/**
 * Sensitive field kind of a form field from its attributes, or null. Same
 * rules as the in-page scan: type=password, autocomplete tokens, then words
 * in name / id / placeholder / label.
 */
export function sensitiveFieldKind(field: { inputType?: string; autocomplete?: string; name?: string; id?: string; placeholder?: string; label?: string; description?: string }): SensitiveFieldKind | null {
    if (String(field.inputType ?? "").toLowerCase() === "password") return "password";
    for (const token of String(field.autocomplete ?? "").toLowerCase().split(/\s+/)) {
        const kind = AUTOCOMPLETE_KINDS[token];
        if (kind) return kind;
    }
    const desc = String(field.description ?? "");
    if (/\binput\[type=password\]/i.test(desc)) return "password";
    const text = normalizeWords([field.name, field.id, field.placeholder, field.label, stripDescriptionValue(desc)].filter(Boolean).join(" "));
    if (!text) return null;
    for (const [re, kind] of fieldRes()) if (re.test(text)) return kind;
    return null;
}

/** Removes `value="..."` / `selected="..."` from a labeler description so a field's contents never count as its name. */
function stripDescriptionValue(desc: string): string {
    return desc.replace(/\b(value|selected)="[^"]*"/g, " ");
}

/** Luhn check on a digit string. */
export function luhnValid(digits: string): boolean {
    if (!/^\d+$/.test(digits)) return false;
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let d = digits.charCodeAt(i) - 48;
        if (double) {
            d *= 2;
            if (d > 9) d -= 9;
        }
        sum += d;
        double = !double;
    }
    return sum % 10 === 0;
}

/** True when `text` is (just) a Luhn-valid 13-19 digit number, separators allowed. */
export function looksLikeCardNumber(text: string): boolean {
    const t = String(text ?? "").trim();
    if (!/^\d[\d ‐-]{11,22}\d$/.test(t)) return false;
    const digits = t.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhnValid(digits);
}

function isRiskFlag(risk: ActionContext["risk"]): boolean {
    if (risk === true) return true;
    if (typeof risk !== "string") return false;
    const r = risk.trim().toLowerCase();
    return r !== "" && !["false", "no", "none", "low", "safe", "0"].includes(r);
}

/** The words an element is known by: text, aria/description (minus its value), name, id. */
function targetWords(t: ActionTarget | undefined): string {
    if (!t) return "";
    let desc = t.description ? stripDescriptionValue(t.description).replace(/^\S+/, " ") : ""; // drop the `button[role=x]` head
    // Icon hints are identifiers (class names, test ids): split those camelCase; visible text not.
    const icons: string[] = [];
    desc = desc.replace(/\(icon: ([^)]*)\)/g, (_m, hint: string) => { icons.push(hint); return " "; });
    return [normalizeWords([t.text, desc].filter(Boolean).join(" "), false), normalizeWords(icons.join(" "))].filter(Boolean).join(" ");
}

/**
 * Classifies one action. Pure: looks only at the action, its target element and
 * the URLs. Page sensitivity is NOT folded in here (pass it to approvalNeeded),
 * except for the destination of a navigation.
 */
export function classifySensitiveAction(ctx: ActionContext, page?: SensitivityResult | null): ActionClassification {
    const tool = normalizeToolName(ctx.tool);
    const reasons: string[] = [];
    const categories = new Set<ActionCategory>();
    let severity: ActionSeverity = "none";
    const flag = (category: ActionCategory, sev: Exclude<ActionSeverity, "none">, reason: string) => {
        categories.add(category);
        if (!reasons.includes(reason)) reasons.push(reason);
        if (sev === "critical" || severity === "none") severity = sev;
    };

    if (!isStateChangingAction(ctx)) return { sensitive: false, severity: "none", reasons: [], categories: [] };

    // Navigation to a sensitive URL (checkout, payment, security settings, login, banking).
    if (NAVIGATION_TOOLS.has(tool) || ctx.destinationUrl) {
        const dest = classifySensitiveUrl(ctx.destinationUrl);
        if (dest.sensitive) flag("sensitive destination", "critical", `navigates to a sensitive page: ${dest.reasons.join("; ")}`);
    }

    const t = ctx.target;
    const words = targetWords(t);

    // Typing into a password / card / PIN / OTP field.
    const fieldKind = t?.fieldKind ?? (t ? sensitiveFieldKind({ ...t, label: t.text }) : null);
    const entersText = TEXT_ENTRY_TOOLS.has(tool) || tool === "select_option";
    if (fieldKind && (entersText || tool === "keypress")) {
        flag("credential entry", "critical", `${entersText ? "enters text into" : "presses a key in"} a ${fieldKind.replace("_", " ")} field`);
    }
    if (entersText && ctx.text && containsCardNumber(ctx.text)) {
        flag("credential entry", "critical", "enters what looks like a card number");
    }

    // The target element's words.
    if (words && !ACTION_WORD_EXCEPTIONS.some(re => re.test(words))) {
        for (const [re, category, sev] of ACTION_WORD_RULES) {
            const m = re.exec(words);
            if (m) flag(category, sev, `${category} action ("${m[0].trim()}")`);
        }
    }

    // Plain submit / continue on a form with sensitive fields, or on a sensitive page.
    const submits = tool === "submit" || SUBMIT_KEYS.has(normalizeKey(ctx.key)) || ctx.pressEnter === true ||
        (t?.inputType && ["submit", "image"].includes(t.inputType.toLowerCase())) ||
        (words !== "" && SUBMIT_WORDS_RE.test(words));
    if (submits && severity === "none") {
        if (t?.formHasSensitiveFields) flag("submission", "critical", "submits a form with password / card fields");
        else if (page?.sensitive) flag("submission", "elevated", "submits a form on a sensitive page");
    }

    if (isRiskFlag(ctx.risk)) flag("model risk", "elevated", "the model marked this action as risky");

    return { sensitive: severity !== "none", severity, reasons, categories: [...categories] };
}

function containsCardNumber(text: string): boolean {
    const re = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
    for (let m = re.exec(text); m; m = re.exec(text)) {
        const digits = m[0].replace(/\D/g, "");
        if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return true;
    }
    return false;
}

// ── The gate ─────────────────────────────────────────────────────────────────

export type ApprovalContext = ActionContext & {
    /** The tab is incognito. */
    incognito?: boolean;
    /** Result of detectSensitivePage for the current page (URL + scan signals if available). */
    page?: SensitivityResult | null;
};

export type ApprovalDecision = {
    /** True: pause and show the Allow/Deny card before running the action. */
    needed: boolean;
    /** Why (shown on the card and reported to the model on Deny). Empty when not needed. */
    reasons: string[];
    /** True when an always-on rule (incognito, sensitive page, critical action) fired, i.e. the mode didn't matter. */
    alwaysOn: boolean;
    /** The classifier's view of the action, for logging. */
    classification: ActionClassification;
};

/**
 * Should this action wait for the user's Allow/Deny? Call once per action at
 * the single command-execution point, with the current Approval mode.
 */
export function approvalNeeded(mode: ApprovalMode, ctx: ApprovalContext): ApprovalDecision {
    const classification = classifySensitiveAction(ctx, ctx.page);
    const stateChanging = isStateChangingAction(ctx);
    const reasons: string[] = [];
    let alwaysOn = false;
    if (!stateChanging) return { needed: false, reasons, alwaysOn, classification };

    // Always-on rules.
    if (ctx.incognito) { reasons.push("incognito tab: every action needs your approval"); alwaysOn = true; }
    // Leaving a sensitive page (navigate elsewhere, open another tab, close it) is harmless;
    // only where it goes matters, and the classifier checks that.
    const leaves = NAVIGATION_TOOLS.has(normalizeToolName(ctx.tool)) || normalizeToolName(ctx.tool) === "close_tab" || normalizeToolName(ctx.tool) === "close_active_tab";
    if (ctx.page?.sensitive && !leaves) { reasons.push(`sensitive page: ${ctx.page.reasons.join("; ")}`); alwaysOn = true; }
    if (classification.severity === "critical") { reasons.push(...classification.reasons); alwaysOn = true; }
    if (alwaysOn) {
        // Add the classifier's elevated reasons too, so the card says everything that was found.
        for (const r of classification.reasons) if (!reasons.includes(r)) reasons.push(r);
        return { needed: true, reasons, alwaysOn, classification };
    }

    if (mode === "strict") {
        reasons.push(...(classification.reasons.length ? classification.reasons : [`Strict approval mode: ${describeAction(ctx)}`]));
        return { needed: true, reasons, alwaysOn, classification };
    }
    if (mode === "balanced" && classification.sensitive) {
        reasons.push(...classification.reasons);
        return { needed: true, reasons, alwaysOn, classification };
    }
    return { needed: false, reasons, alwaysOn, classification };
}

export type PageShareContext = {
    url: string;
    incognito?: boolean;
    page?: SensitivityResult | null;
};

/**
 * Chat `read_page` (1.5): may the page's (masked) text be sent to the chat
 * model without asking? Strict: always asks. Balanced / Autonomous: only
 * incognito tabs and sensitive pages ask (always-on rules). Pages that are not
 * http(s) (internal browser pages) always ask: they are unusual to share and
 * may hold browser data.
 */
export function pageShareApprovalNeeded(mode: ApprovalMode, ctx: PageShareContext): Omit<ApprovalDecision, "classification"> {
    const reasons: string[] = [];
    let alwaysOn = false;
    if (ctx.incognito) { reasons.push("incognito tab: sharing the page needs your approval"); alwaysOn = true; }
    if (ctx.page?.sensitive) { reasons.push(`sensitive page: ${ctx.page.reasons.join("; ")}`); alwaysOn = true; }
    if (!parseWebUrl(ctx.url)) { reasons.push("not a web page"); alwaysOn = true; }
    if (alwaysOn) return { needed: true, reasons, alwaysOn };
    if (mode === "strict") return { needed: true, reasons: ["Strict approval mode: sharing the page content"], alwaysOn };
    return { needed: false, reasons, alwaysOn };
}

function describeAction(ctx: ActionContext): string {
    const tool = normalizeToolName(ctx.tool);
    if (tool === "navigate" || tool === "new_tab") return `${tool.replace("_", " ")} to ${ctx.destinationUrl ?? "a page"}`;
    if (tool === "keypress") return `press ${ctx.key ?? "a key"}`;
    const what = ctx.target?.text || ctx.target?.description;
    return what ? `${tool.replace("_", " ")} ${what.slice(0, 80)}` : tool.replace("_", " ");
}
