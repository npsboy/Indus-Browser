// Word, URL and host lists shared by the sensitive-page detector, the action
// classifier, the text masker and the in-page scan (the scan gets them as JSON
// arguments, because it is serialized and runs in the page). One place to tune.
//
// Matching is done on "normalized" text: lower case, camelCase / snake_case /
// kebab-case split into words, so `cardNumber`, `card_number` and `card-number`
// all read as "card number" (see normalizeWords in sensitivePage.ts).

/** Hosts (and their subdomains) that serve hosted payment fields or payment pages. */
export const PAYMENT_PROVIDER_HOSTS: readonly string[] = [
    "stripe.com", "stripe.network", "stripecdn.com",
    "braintreegateway.com", "braintree-api.com", "braintreepayments.com",
    "adyen.com", "adyenpayments.com", "adyen.link",
    "paypal.com", "paypalobjects.com", "venmo.com",
    "checkout.com", "recurly.com", "chargebee.com",
    "squareup.com", "square.com", "squarecdn.com",
    "klarna.com", "affirm.com", "afterpay.com",
    "authorize.net", "worldpay.com", "cybersource.com", "globalpay.com", "2checkout.com", "paddle.com",
    "razorpay.com", "paytm.com", "paytm.in", "cashfree.com", "payu.in", "payu.com", "juspay.in", "ccavenue.com", "billdesk.com", "phonepe.com",
    "pay.google.com", "payments.google.com", "pay.amazon.com",
];

/** Hosts that are sign-in / identity pages. */
export const AUTH_PROVIDER_HOSTS: readonly string[] = [
    "accounts.google.com", "login.microsoftonline.com", "login.live.com", "account.live.com",
    "appleid.apple.com", "idmsa.apple.com", "signin.aws.amazon.com",
    "login.yahoo.com", "auth0.com", "okta.com", "oktapreview.com", "onelogin.com", "duosecurity.com",
];

/**
 * Banking / money hosts. Not exhaustive: host labels ending in "bank" or
 * containing "banking" are matched by pattern too (BANK_HOST_RE).
 */
export const FINANCE_HOSTS: readonly string[] = [
    "paypal.com", "venmo.com", "wise.com", "revolut.com", "monzo.com", "cash.app", "zellepay.com",
    "dashboard.stripe.com", "coinbase.com", "binance.com", "kraken.com", "robinhood.com", "etrade.com",
    "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com", "citibank.com", "capitalone.com",
    "americanexpress.com", "discover.com", "usbank.com", "schwab.com", "fidelity.com", "vanguard.com",
    "hsbc.com", "hsbc.co.uk", "hsbc.co.in", "barclays.co.uk", "barclays.com", "lloydsbank.com", "natwest.com", "santander.com",
    "onlinesbi.sbi", "onlinesbi.com", "sbi.co.in", "hdfcbank.com", "icicibank.com", "axisbank.com", "kotak.com",
    "netbanking.hdfcbank.com", "paytmbank.com", "zerodha.com", "groww.in", "upstox.com",
];

/** Host label patterns: "...bank" labels (hdfcbank, usbank) and "*banking*" labels (netbanking, onlinebanking). */
export const BANK_HOST_RE = /(^|\.)([a-z0-9-]*bank|[a-z0-9-]*banking[a-z0-9-]*)(\.|$)/;

/** Leading subdomain labels that mark checkout / sign-in hosts (checkout.example.com, login.example.com). */
export const SENSITIVE_SUBDOMAINS: Readonly<Record<string, string>> = {
    checkout: "checkout",
    pay: "payment",
    payment: "payment",
    payments: "payment",
    billing: "payment",
    wallet: "payment",
    secure: "payment",
    login: "login",
    signin: "login",
    auth: "login",
    sso: "login",
    accounts: "account security",
    account: "account security",
    id: "login",
    identity: "login",
    netbanking: "banking",
    banking: "banking",
};

/**
 * URL path patterns, tested against the normalized pathname (lower case,
 * separators turned into "/" boundaries). Each entry: regex, category.
 * The query string is never tested, so `?return=/checkout` does not count.
 */
export const SENSITIVE_PATH_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
    [/\/(checkout|check-out|secure-checkout|onepagecheckout|place-?order|placeorder|order-?review|review-?order)(\/|$|\.)/, "checkout"],
    [/\/cart\/(checkout|payment)/, "checkout"],
    [/\/gp\/buy\//, "checkout"],
    [/\/buy\/(spc|checkout|payselect|addressselect)/, "checkout"],
    [/\/(payment|payments|pay|paynow|pay-now|billing|purchase|purchases\/new|donate|subscribe\/payment)(\/|$|\.)/, "payment"],
    [/\/(wallet|transfer|transfers|send-money|sendmoney|withdraw|withdrawal|payee|payees|beneficiary|fund-?transfer)(\/|$|\.)/, "money transfer"],
    [/\/(netbanking|onlinebanking|online-banking|banking)(\/|$|\.)/, "banking"],
    // A bare /security is only a settings page under an account/settings path (or on an
    // account host, see sensitivePage.ts); elsewhere it is usually a policy page.
    [/\/(settings|account|accounts|myaccount|profile|preferences|user)\/(security|privacy-and-security|signin-options|login-and-security|sign-in-and-security)(\/|$|\.)/, "account security"],
    [/\/(account-?security|security-?settings|signin-?options|login-?and-?security)(\/|$|\.)/, "account security"],
    [/\/(password|passwords|change-?password|reset-?password|forgot-?password|new-?password|update-?password)(\/|$|\.)/, "account security"],
    [/\/(2fa|two-?factor|two-?step|mfa|totp|otp|verify-?otp|authenticator|passkeys?|app-?passwords?|recovery-?codes?)(\/|$|\.)/, "account security"],
    [/\/(delete-?account|close-?account|deactivate|account\/delete|account\/close)(\/|$|\.)/, "account deletion"],
    [/\/(login|log-in|signin|sign-in|logon|log-on|sign_in|log_in|auth\/login|oauth2?\/authorize|authorize|sso)(\/|$|\.)/, "login"],
    [/\/api-?keys?|\/tokens\/new|\/personal-access-tokens/, "account security"],
];

/**
 * Title / heading phrases that mark a page sensitive. Whole-word matches on
 * normalized text. Kept to phrases that rarely appear on ordinary pages.
 */
export const SENSITIVE_HEADING_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
    [/\b(secure )?checkout\b/, "checkout"],
    [/\b(review|place|confirm|complete) (your )?(order|purchase)\b/, "checkout"],
    [/\b(payment (method|details|information|options)|enter (your )?(card|payment)|card details|billing (details|information|address)|pay now|make (a )?payment)\b/, "payment"],
    [/\b(sign in|log in|login|enter (your )?password)\b/, "login"],
    [/\b(two factor|two step|2 ?fa|verification code|one time (password|passcode|code)|enter (the )?(otp|code)|authenticator app)\b/, "account security"],
    [/\b(security settings|change (your )?password|reset (your )?password|account security|sign in (and|&) security|passkeys?)\b/, "account security"],
    [/\b(net ?banking|online banking|internet banking|send money|transfer (money|funds)|fund transfer|add (a )?(payee|beneficiary))\b/, "banking"],
    [/\b(delete|close|deactivate) (your )?account\b/, "account deletion"],
];

// ── Field kinds (shared with the in-page scan) ───────────────────────────────

/** Kinds of sensitive form field the scan and the masker know about. */
export type SensitiveFieldKind = "password" | "pin" | "otp" | "card_number" | "card_cvc" | "card_expiry" | "ssn";

/** autocomplete tokens → field kind. Per the HTML autofill spec. */
export const AUTOCOMPLETE_KINDS: Readonly<Record<string, SensitiveFieldKind>> = {
    "current-password": "password",
    "new-password": "password",
    "one-time-code": "otp",
    "cc-number": "card_number",
    "cc-csc": "card_cvc",
    "cc-exp": "card_expiry",
    "cc-exp-month": "card_expiry",
    "cc-exp-year": "card_expiry",
};

/**
 * Patterns over a field's normalized name/id/placeholder/aria-label/label text
 * → field kind. Order matters: first match wins. Sources (strings) so they can
 * be passed into the page as JSON and rebuilt there.
 *
 * "pin code" / "pincode" is a postal code in India and must stay unmasked, so
 * PIN only matches when it is not followed by "code" (or is qualified: ATM/UPI/M-PIN).
 */
export const FIELD_KIND_PATTERNS: ReadonlyArray<readonly [string, SensitiveFieldKind]> = [
    ["\\b(password|passwd|passcode|pwd|pass phrase|passphrase)\\b", "password"],
    ["\\b(cvv2?|cvc2?|cvn|csc|cid|card security|security code|card verification|verification value)\\b", "card_cvc"],
    ["\\b(card ?number|card ?no|cc ?num(ber)?|ccnum|credit card|debit card|pan number|card pan)\\b", "card_number"],
    ["\\b(exp(iry|iration)? ?(date|month|year|mm|yy)|cc ?exp|card ?exp(iry)?|valid thru|mm ?yy)\\b", "card_expiry"],
    ["\\b(otp|one time (password|passcode|code|pin)|verification code|auth(entication)? code|2fa|two factor|totp|sms code|security token|mfa code)\\b", "otp"],
    ["\\b((atm|upi|card|secret|transaction|t|m) ?pin|mpin|tpin)\\b", "pin"],
    ["\\bpin\\b(?! ?code)", "pin"],
    ["\\b(ssn|social security( number)?)\\b", "ssn"],
];

/** iframe name/title/id/src hints that it hosts card or sign-in fields. Normalized text. */
export const SENSITIVE_FRAME_HINT = "\\b(card|cards|payment|payments|pay|checkout|cvv|cvc|credit|debit|3ds|three ds|threeds|secure ?fields?|hosted ?fields?|login|signin|sign in|auth|password|otp|wallet|bank)\\b";
