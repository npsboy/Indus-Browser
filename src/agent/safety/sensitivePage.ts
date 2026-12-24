// Sensitive-page detector (PLAN.md 1.2 / 1.5). Pure TS, runs in main.
//
// A page is "sensitive" when acting on it or sending it to a model needs the
// user's explicit approval in every Approval mode, and when its screenshot is
// never sent (only the masked text snapshot): checkout / payment / billing,
// banking and money transfer, account security (password, 2FA, passkeys,
// account deletion) and sign-in pages.
//
// Signals, strongest first:
//   1. Page-scan signals: a visible password / card / CVV / OTP / PIN field, or
//      a payment-provider iframe (from pageScan.ts). These alone are enough.
//   2. URL: known finance / payment / identity hosts, sensitive subdomains
//      (checkout., login., ...), and path patterns (/checkout, /payment, ...).
//      The query string and fragment are ignored, so `?next=/checkout` is not a
//      checkout page.
//   3. Title and headings ("Secure checkout", "Sign in", "Two-factor ...").
//      Weaker: an article titled "How to reset your password" must not count,
//      so when scan signals are available and the page has no form field at all,
//      title/heading matches are ignored.

import {
    AUTH_PROVIDER_HOSTS,
    BANK_HOST_RE,
    FINANCE_HOSTS,
    PAYMENT_PROVIDER_HOSTS,
    SENSITIVE_HEADING_PATTERNS,
    SENSITIVE_PATH_PATTERNS,
    SENSITIVE_SUBDOMAINS,
} from "./keywords";

/** Facts gathered in the page by the scan (see pageScan.ts → SensitiveScanResult.signals). */
export type PageSignals = {
    /** Visible password fields (type=password or autocomplete *-password). */
    passwordFields: number;
    /** Visible card number / CVV / expiry fields. */
    cardFields: number;
    /** Visible OTP / verification-code fields. */
    otpFields: number;
    /** Visible PIN fields (not postal "PIN codes"). */
    pinFields: number;
    /** Visible editable fields of any kind (inputs, textareas, selects, contenteditable). */
    formFields: number;
    /** Visible iframes whose host is a known payment / sign-in provider. */
    providerFrames: number;
};

export type PageInput = {
    url: string;
    title?: string;
    /** Visible h1-h3 / role=heading texts, a handful is enough. */
    headings?: string[];
    signals?: Partial<PageSignals>;
};

export type SensitivityResult = {
    sensitive: boolean;
    /** Human-readable reasons, e.g. "checkout URL (/checkout)". Empty when not sensitive. */
    reasons: string[];
    /** Distinct categories behind the reasons (checkout, payment, login, ...). */
    categories: string[];
};

/**
 * Lower-cases and splits snake_case / kebab-case (and, unless `splitCamel` is
 * false, camelCase) into words. Visible text should not be camel-split
 * ("PayPal" is not "pay pal"); identifiers (name, id, class) should.
 */
export function normalizeWords(text: string, splitCamel = true): string {
    let s = String(text ?? "");
    if (splitCamel) s = s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
    return s
        .toLowerCase()
        .replace(/[_\-.:/\\|]+/g, " ")
        .replace(/[^\p{L}\p{N}\s&]+/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/** Parses a URL; null for anything that isn't http(s). */
export function parseWebUrl(url: string | undefined | null): URL | null {
    if (!url) return null;
    try {
        const u = new URL(url);
        return u.protocol === "http:" || u.protocol === "https:" ? u : null;
    } catch {
        return null;
    }
}

/**
 * True when `host` is `entry` or a subdomain of it. An entry with a path
 * ("example.com/pay") also requires the path prefix.
 */
export function hostMatches(host: string, entry: string, pathname = "/"): boolean {
    const slash = entry.indexOf("/");
    const entryHost = slash >= 0 ? entry.slice(0, slash) : entry;
    const entryPath = slash >= 0 ? entry.slice(slash) : "";
    const h = host.toLowerCase().replace(/\.$/, "");
    const hostOk = h === entryHost || h.endsWith("." + entryHost);
    return hostOk && (!entryPath || pathname.toLowerCase().startsWith(entryPath));
}

export function isPaymentProviderHost(host: string): boolean {
    return PAYMENT_PROVIDER_HOSTS.some(e => hostMatches(host, e));
}

export function isAuthProviderHost(host: string): boolean {
    return AUTH_PROVIDER_HOSTS.some(e => hostMatches(host, e));
}

/** URL-only part of the detector: host and path rules. Usable for navigation targets. */
export function classifySensitiveUrl(url: string | undefined | null): SensitivityResult {
    const reasons: string[] = [];
    const categories = new Set<string>();
    const add = (category: string, reason: string) => {
        categories.add(category);
        if (!reasons.includes(reason)) reasons.push(reason);
    };
    const u = parseWebUrl(url);
    if (!u) return { sensitive: false, reasons: [], categories: [] };
    const host = u.hostname.toLowerCase();
    const path = decodeSafe(u.pathname).toLowerCase().replace(/_/g, "-");

    if (FINANCE_HOSTS.some(e => hostMatches(host, e))) add("banking", `banking / payments site (${host})`);
    else if (BANK_HOST_RE.test(host)) add("banking", `banking site (${host})`);
    if (isPaymentProviderHost(host)) add("payment", `payment provider page (${host})`);
    if (isAuthProviderHost(host)) add("login", `sign-in provider page (${host})`);

    // Leading subdomain label: checkout.example.com, login.example.com. Needs at least
    // three labels so "pay.com" itself isn't read as a "pay." subdomain.
    const labels = host.split(".");
    if (labels.length >= 3) {
        const first = labels[0];
        const category = SENSITIVE_SUBDOMAINS[first];
        if (category) add(category, `${category} subdomain (${host})`);
        // myaccount.google.com/security and the like.
        if (/account/.test(first) && /^\/security(\/|$)/.test(path)) add("account security", `account security page (${host}${u.pathname})`);
    }

    for (const [re, category] of SENSITIVE_PATH_PATTERNS) {
        const m = re.exec(path);
        if (m) add(category, `${category} URL (${m[0].replace(/[/.]$/, "")})`);
    }
    return { sensitive: reasons.length > 0, reasons, categories: [...categories] };
}

/** Headings/title rule (see the file comment for when it is ignored). */
export function classifySensitiveHeadings(texts: string[]): SensitivityResult {
    const reasons: string[] = [];
    const categories = new Set<string>();
    for (const raw of texts) {
        const text = normalizeWords(raw).slice(0, 300);
        if (!text) continue;
        for (const [re, category] of SENSITIVE_HEADING_PATTERNS) {
            const m = re.exec(text);
            if (!m) continue;
            categories.add(category);
            const reason = `${category} heading ("${m[0]}")`;
            if (!reasons.includes(reason)) reasons.push(reason);
        }
    }
    return { sensitive: reasons.length > 0, reasons, categories: [...categories] };
}

/**
 * Decides whether a page is sensitive. Call with the URL alone (cheap, before
 * any scan) or with the scan's title / headings / signals for the full answer.
 */
export function detectSensitivePage(input: PageInput): SensitivityResult {
    const reasons: string[] = [];
    const categories = new Set<string>();
    const merge = (r: SensitivityResult) => {
        for (const c of r.categories) categories.add(c);
        for (const x of r.reasons) if (!reasons.includes(x)) reasons.push(x);
    };
    const s = input.signals ?? {};
    const n = (v: number | undefined) => (typeof v === "number" && v > 0 ? v : 0);
    if (n(s.passwordFields)) { categories.add("login"); reasons.push("password field on the page"); }
    if (n(s.cardFields)) { categories.add("payment"); reasons.push("card field on the page"); }
    if (n(s.otpFields)) { categories.add("account security"); reasons.push("one-time code field on the page"); }
    if (n(s.pinFields)) { categories.add("account security"); reasons.push("PIN field on the page"); }
    if (n(s.providerFrames)) { categories.add("payment"); reasons.push("payment or sign-in provider frame on the page"); }

    merge(classifySensitiveUrl(input.url));

    const headingTexts = [input.title ?? "", ...(input.headings ?? [])].filter(Boolean);
    const noFormAtAll = input.signals !== undefined && typeof s.formFields === "number" && s.formFields === 0;
    if (headingTexts.length && !noFormAtAll) merge(classifySensitiveHeadings(headingTexts));

    return { sensitive: reasons.length > 0, reasons, categories: [...categories] };
}

function decodeSafe(s: string): string {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
}
