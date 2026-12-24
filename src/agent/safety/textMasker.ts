// Text masker (PLAN.md 1.2 / 1.5). Pure TS, runs in main on every text that
// leaves for a model: the DOM snapshot, element descriptions, the chat
// `read_page` result.
//
// Masked:
//   - card numbers: 13-19 digits, Luhn-valid, with a known card prefix. Grouped
//     the way cards are printed (4-4-4-4, 4-6-5, ...) they are masked anywhere;
//     as one unbroken run only next to a card word (card, visa, ...) or when they
//     are a field's whole value. Order ids (403-1234567-1234567), tracking and
//     phone numbers do not have card grouping, so they stay.
//   - CVV / CVC / security codes, OTP / verification codes and PINs when the
//     digits follow their keyword closely ("CVV: 123", "Your OTP is 482913").
//   - "password: <secret>" / "password is <secret>" when the secret looks like
//     one (no spaces, has a digit or symbol).
//   - the value of any field the page scan flagged (password, PIN, OTP, card,
//     CVV, expiry, SSN): maskElementDescription / maskFieldValue.
// Never masked: emails, postal addresses (Indian "PIN code" / "Pincode" is a
// postal code), prices, dates, times, phone numbers, order ids.
//
// Idempotent: replacements contain no digits, so masking twice changes nothing.

import { luhnValid, sensitiveFieldKind } from "./sensitiveAction";
import type { SensitiveFieldKind } from "./keywords";

export const MASK = {
    card: "[masked card number]",
    cvc: "[masked security code]",
    otp: "[masked code]",
    pin: "[masked PIN]",
    password: "[masked password]",
    expiry: "[masked expiry]",
    ssn: "[masked SSN]",
    value: "[masked]",
} as const;

const KIND_MASK: Record<SensitiveFieldKind, string> = {
    password: MASK.password,
    pin: MASK.pin,
    otp: MASK.otp,
    card_number: MASK.card,
    card_cvc: MASK.cvc,
    card_expiry: MASK.expiry,
    ssn: MASK.ssn,
};

/** The replacement text for a field of this kind. */
export function maskFor(kind: SensitiveFieldKind): string {
    return KIND_MASK[kind];
}

/** Card prefixes (IIN ranges, loosely): Visa 4, Mastercard 2/5, Amex 34/37, Discover/RuPay/UnionPay 6, JCB/Diners 3, RuPay 8. */
function hasCardPrefix(digits: string): boolean {
    return /^(4|5[1-5]|2[2-7]|3[0-9]|6|8[12]|50)/.test(digits);
}

function isCardDigits(digits: string): boolean {
    return digits.length >= 13 && digits.length <= 19 && hasCardPrefix(digits) && luhnValid(digits);
}

// Card-style grouping: 4-4-4-4(-3), 4-4-4-1..4, 4-6-5 (Amex), 4-6-4 (Diners). Separator: space, hyphen, non-breaking space, dot.
const SEP = "[ \\u00a0.\\-‐]";
const GROUPED_CARD_RE = new RegExp(
    `(?<![\\d\\w.\\-])(?:\\d{4}${SEP}\\d{4}${SEP}\\d{4}${SEP}\\d{1,7}|\\d{4}${SEP}\\d{4}${SEP}\\d{4}${SEP}\\d{4}${SEP}\\d{3}|\\d{4}${SEP}\\d{6}${SEP}\\d{4,5})(?![\\d]|[.\\-]\\d)`,
    "g",
);
const RUN_CARD_RE = /(?<![\d\w.\-/])\d{13,19}(?![\d]|[.\-/]\d)/g;
const CARD_WORD_RE = /\b(card|cards|credit|debit|visa|master ?card|amex|american express|discover|rupay|maestro|diners|jcb|unionpay|cc|pan)\b/i;

/** How close (characters) a keyword must be before the secret it labels. */
const NEAR = 24;

// Keyword-anchored secrets. Group "gap" is what sits between keyword and value; it holds no digits.
const CVC_RE = new RegExp(
    `\\b(cvv2?|cvc2?|cvn|csc|cid|card security code|security code|card verification (?:code|value|number))\\b([^\\d\\n]{0,${NEAR}}?)(?<!\\d)(\\d{3,4})(?![\\d]|[.,:/\\-]\\d)`,
    "gi",
);
const OTP_RE = new RegExp(
    `\\b(otp|one[- ]time (?:password|passcode|code|pin)|verification code|verify code|confirmation code is|authentication code|auth code|security code|login code|sign[- ]?in code|2fa code|two[- ]factor (?:authentication )?code|passcode|access code|(?:your|the) (?:verification |login |sign[- ]?in |security |one[- ]time |otp |access )?code is)\\b([^\\d\\n]{0,${NEAR}}?)(?<![\\d+])(\\d{3}[ \\-]?\\d{1,5}|\\d{4,8})(?![\\d]|[.,:/\\-]\\d)`,
    "gi",
);
// Qualified PINs: 4-6 digits. A bare "PIN" (not "PIN code" / "pincode", which is a postal code)
// only with exactly 4 digits: Indian postal PINs are 6 digits and stay.
const PIN_QUALIFIED_RE = new RegExp(
    `\\b((?:atm|upi|card|secret|transaction|your|new|m|t)[- ]?pin|mpin|tpin|pin (?:is|number))\\b(?! ?code)([^\\d\\n]{0,${NEAR}}?)(?<!\\d)(\\d{4,6})(?![\\d]|[.,:/\\-]\\d)`,
    "gi",
);
const PIN_BARE_RE = new RegExp(
    `\\b(pin)\\b(?! ?code)([^\\d\\n]{0,12}?)(?<!\\d)(\\d{4})(?![\\d]|[.,:/\\-]\\d)`,
    "gi",
);
// SMS style, code first: "482913 is your Google verification code".
const OTP_FIRST_RE = /(?<!\d)\d{4,8}(?!\d)(?=\s+is\s+your\s+(?:\S+\s+){0,3}?(?:code|otp|pin|passcode|password)\b)/gi;
// "password: s3cret!" / "password is s3cret!". The secret: 6-64 non-space chars with a digit or symbol.
const PASSWORD_RE = /\b(password|passwd|passcode|pwd)\b(\s*(?:is|was|:|=|-)\s*)("?)([^\s"[\]]{6,64})\3/gi;

function looksLikeSecret(token: string): boolean {
    if (/^\[masked/.test(token)) return false;
    if (/^[*•●·x]+$/i.test(token)) return false; // already hidden by the site
    if (/^(required|optional|incorrect|invalid|forgotten?|hidden|changed|updated|reset)$/i.test(token)) return false;
    // Trailing punctuation is sentence punctuation ("Password: Forgot?"), not part of a secret.
    const core = token.replace(/[?.!,;:)]+$/, "");
    return core.length >= 6 && (/\d/.test(core) || /[^\p{L}\p{N}]/u.test(core));
}

/**
 * Masks card numbers, CVVs, OTPs, PINs and inline passwords in free text.
 * Safe on any text (DOM snapshot, page text, element descriptions).
 */
export function maskSensitiveText(text: string): string {
    if (!text) return text;
    let out = String(text);

    out = out.replace(GROUPED_CARD_RE, (m) => (isCardDigits(m.replace(/\D/g, "")) ? MASK.card : m));
    out = out.replace(RUN_CARD_RE, (m, offset: number, whole: string) => {
        if (!isCardDigits(m)) return m;
        const before = whole.slice(Math.max(0, offset - 40), offset);
        return CARD_WORD_RE.test(before) ? MASK.card : m;
    });

    out = out.replace(CVC_RE, (_m, kw: string, gap: string) => `${kw}${gap}${MASK.cvc}`);
    out = out.replace(OTP_RE, (_m, kw: string, gap: string) => `${kw}${gap}${MASK.otp}`);
    out = out.replace(OTP_FIRST_RE, MASK.otp);
    out = out.replace(PIN_QUALIFIED_RE, (_m, kw: string, gap: string) => `${kw}${gap}${MASK.pin}`);
    out = out.replace(PIN_BARE_RE, (_m, kw: string, gap: string) => `${kw}${gap}${MASK.pin}`);
    out = out.replace(PASSWORD_RE, (m, kw: string, sep: string, q: string, secret: string) =>
        looksLikeSecret(secret) ? `${kw}${sep}${q}${MASK.password}${q}` : m);
    return out;
}

/**
 * Masks a whole field value. With a known kind the value is always replaced;
 * without one, only a value that is entirely a card number is.
 */
export function maskFieldValue(value: string, kind?: SensitiveFieldKind | null): string {
    if (!value) return value;
    if (kind) return /^\[masked/.test(value) ? value : maskFor(kind);
    const t = value.trim();
    if (/^\d[\d \u00a0\-]{11,22}\d$/.test(t) && isCardDigits(t.replace(/\D/g, ""))) return MASK.card;
    return maskSensitiveText(value);
}

/**
 * Masks one labeler element description (`input[type=text] "Card number" value="4111 ..."`).
 * The `value="..."` part is replaced when `kind` is given (the scan flagged the
 * element) or when the description itself names a sensitive field; the rest
 * goes through maskSensitiveText.
 */
export function maskElementDescription(description: string, kind?: SensitiveFieldKind | null): string {
    if (!description) return description;
    const fieldKind = kind ?? (/^(input|textarea|select)\b/i.test(description) || /\[role=(textbox|spinbutton|combobox)\]/.test(description)
        ? sensitiveFieldKind({ description })
        : null);
    // The labeler doesn't escape quotes inside values, so a value runs to the last quote before
    // the next flag ("(disabled)"), the next attr="..." or the end.
    let out = description.replace(/\b(value|selected)="(.*?)"(?=\s\(|\s\w+="|\s*$)/g, (_m, attr: string, val: string) =>
        `${attr}="${maskFieldValue(val, fieldKind)}"`);
    out = maskSensitiveText(out);
    return out;
}

/** Element-like record with a description, e.g. the labeler's LabeledElement. */
export type DescribedElement = { label: string; description: string };

/**
 * Masks the descriptions of a list of labelled elements. `sensitiveLabels`
 * maps label → field kind for the elements the page scan flagged (see
 * pageScan.ts → mapScanToLabels); the others get description-based masking.
 * Returns new objects; the input is not modified.
 */
export function maskElementDescriptions<T extends DescribedElement>(elements: readonly T[], sensitiveLabels?: ReadonlyMap<string, SensitiveFieldKind>): T[] {
    return elements.map(e => ({ ...e, description: maskElementDescription(e.description, sensitiveLabels?.get(e.label) ?? null) }));
}
