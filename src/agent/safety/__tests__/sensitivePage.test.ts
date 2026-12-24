import { test } from "node:test";
import assert from "node:assert/strict";
import { detectSensitivePage, classifySensitiveUrl, normalizeWords, hostMatches } from "../sensitivePage";
import { assessScannedPage } from "../index";

test("normalizeWords splits identifiers", () => {
    assert.equal(normalizeWords("cardNumber"), "card number");
    assert.equal(normalizeWords("cc_exp-month"), "cc exp month");
    assert.equal(normalizeWords("CVVCode"), "cvv code");
});

test("hostMatches", () => {
    assert.ok(hostMatches("js.stripe.com", "stripe.com"));
    assert.ok(hostMatches("stripe.com", "stripe.com"));
    assert.ok(!hostMatches("notstripe.com", "stripe.com"));
});

test("sensitive URLs", () => {
    const sensitive = [
        "https://www.amazon.in/gp/buy/spc/handlers/display.html?hasWorkingJavascript=1",
        "https://shop.example.com/checkout",
        "https://shop.example.com/cart/checkout/step-2",
        "https://example.com/payment/methods",
        "https://example.com/billing",
        "https://checkout.example.com/",
        "https://github.com/settings/security",
        "https://myaccount.google.com/security",
        "https://example.com/account/change-password",
        "https://example.com/settings/two-factor",
        "https://accounts.google.com/v3/signin/identifier",
        "https://example.com/login",
        "https://example.com/users/sign_in",
        "https://www.paypal.com/myaccount/summary",
        "https://netbanking.hdfcbank.com/netbanking/",
        "https://www.icicibank.com/",
        "https://example.com/account/delete",
    ];
    for (const url of sensitive) {
        const r = classifySensitiveUrl(url);
        assert.ok(r.sensitive, `${url} should be sensitive`);
        assert.ok(r.reasons.length > 0);
    }
    const ordinary = [
        "https://www.google.com/search?q=checkout+counter",
        "https://news.example.com/article/how-to-pay-less-tax",
        "https://example.com/products/123?next=/checkout",
        "https://www.bankrate.com/mortgages/",
        "https://www.amazon.in/s?k=headphones",
        "https://example.com/security", // a policy page, not account settings
        "https://en.wikipedia.org/wiki/Payment_card",
        "about:blank",
        "chrome://settings",
        "not a url",
    ];
    for (const url of ordinary) assert.equal(classifySensitiveUrl(url).sensitive, false, url);
});

test("page signals decide on their own", () => {
    const r = detectSensitivePage({ url: "https://blog.example.com/post/1", signals: { passwordFields: 1, formFields: 2 } });
    assert.ok(r.sensitive);
    assert.ok(r.categories.includes("login"));
    assert.ok(detectSensitivePage({ url: "https://x.example/a", signals: { cardFields: 2 } }).sensitive);
    assert.ok(detectSensitivePage({ url: "https://x.example/a", signals: { providerFrames: 1 } }).sensitive);
    assert.ok(detectSensitivePage({ url: "https://x.example/a", signals: { otpFields: 1 } }).sensitive);
    assert.equal(detectSensitivePage({ url: "https://x.example/a", signals: { formFields: 3 } }).sensitive, false);
});

test("titles and headings count unless the page has no form at all", () => {
    assert.ok(detectSensitivePage({ url: "https://x.example/a", title: "Secure Checkout" }).sensitive);
    assert.ok(detectSensitivePage({ url: "https://x.example/a", headings: ["Sign in to your account"], signals: { formFields: 2 } }).sensitive);
    // An article about passwords: headings match, but there is no form, so it isn't a sensitive page.
    assert.equal(detectSensitivePage({ url: "https://x.example/a", title: "How to reset your password", signals: { formFields: 0 } }).sensitive, false);
    assert.equal(detectSensitivePage({ url: "https://x.example/a", title: "Best headphones 2026", headings: ["Our picks"] }).sensitive, false);
});

test("assessScannedPage falls back to the URL without a scan", () => {
    assert.ok(assessScannedPage(null, "https://example.com/checkout").sensitive);
    assert.equal(assessScannedPage(null, "https://example.com/").sensitive, false);
});
