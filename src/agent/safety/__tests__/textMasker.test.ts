import { test } from "node:test";
import assert from "node:assert/strict";
import { maskSensitiveText, maskElementDescription, maskElementDescriptions, maskFieldValue, MASK } from "../textMasker";
import { luhnValid, looksLikeCardNumber } from "../sensitiveAction";

test("luhn", () => {
    assert.equal(luhnValid("4111111111111111"), true);
    assert.equal(luhnValid("4111111111111112"), false);
    assert.equal(luhnValid("378282246310005"), true);
    assert.equal(looksLikeCardNumber("4111 1111 1111 1111"), true);
    assert.equal(looksLikeCardNumber("4111-1111-1111-1112"), false);
});

test("masks grouped card numbers anywhere", () => {
    const cases = [
        "4111 1111 1111 1111",
        "4111-1111-1111-1111",
        "5555 5555 5555 4444",
        "3782 822463 10005", // Amex 4-6-5
        "Paid with 4242 4242 4242 4242 yesterday",
    ];
    for (const c of cases) {
        const out = maskSensitiveText(c);
        assert.ok(out.includes(MASK.card), `${c} → ${out}`);
        assert.ok(!/\d{4}[ -]\d{4}/.test(out), `${c} → ${out}`);
    }
});

test("masks an unbroken card number only next to a card word", () => {
    assert.equal(maskSensitiveText("Card number: 4111111111111111"), `Card number: ${MASK.card}`);
    assert.equal(maskSensitiveText("Visa 4012888888881881 expires soon"), `Visa ${MASK.card} expires soon`);
    // A Luhn-valid 16-digit id with no card word nearby stays (could be an order / tracking id).
    assert.equal(maskSensitiveText("Tracking 4111111111111111"), "Tracking 4111111111111111");
});

test("does not mangle ordinary numbers", () => {
    const keep = [
        "Order #403-1234567-1234567 placed on 24 Dec 2026",
        "Total: $1,234.56 (incl. ₹ 99,999.00 tax)",
        "Call +91 98765 43210 or (415) 555-2671",
        "Date 2026-12-24 10:30:00, ref 20261224103000",
        "ISBN 978-3-16-148410-0",
        "Invoice 1234567890123 is due", // 13 digits, no card word, not Luhn-checked as card
        "Price 4999, qty 2, item 123456",
        "Model no. 4111 1111", // too short
        "Bengaluru, Karnataka, PIN 560001, India",
        "Pincode: 560001",
        "PIN code 560001",
        "Zip code is 94103",
        "Enter the verification code we sent to +1 415 555 2671",
        "Your OTP is valid for 10 minutes",
        "Security code expires in 15 minutes",
        "Password: must be at least 8 characters",
        "Password: Forgot?",
        "alice@example.com, 221B Baker Street, London NW1 6XE",
        "Flight AI 101 departs 06:45, seat 12A",
        "Coupon code SAVE20 applied",
    ];
    for (const k of keep) assert.equal(maskSensitiveText(k), k, k);
});

test("masks CVV, OTP, PIN and inline passwords near their keywords", () => {
    assert.equal(maskSensitiveText("CVV: 123"), `CVV: ${MASK.cvc}`);
    assert.equal(maskSensitiveText("cvc 1234"), `cvc ${MASK.cvc}`);
    assert.equal(maskSensitiveText("Security code: 987"), `Security code: ${MASK.cvc}`);
    assert.equal(maskSensitiveText("Your OTP is 482913. Do not share it."), `Your OTP is ${MASK.otp}. Do not share it.`);
    assert.equal(maskSensitiveText("Verification code: 123-456"), `Verification code: ${MASK.otp}`);
    assert.equal(maskSensitiveText("Your code is 5521"), `Your code is ${MASK.otp}`);
    assert.equal(maskSensitiveText("G-123456 is your Google verification code"), `G-${MASK.otp} is your Google verification code`);
    assert.equal(maskSensitiveText("Order 123456 is your order number"), "Order 123456 is your order number");
    assert.equal(maskSensitiveText("one-time password 77881234"), `one-time password ${MASK.otp}`);
    assert.equal(maskSensitiveText("ATM PIN: 4321"), `ATM PIN: ${MASK.pin}`);
    assert.equal(maskSensitiveText("UPI PIN 654321"), `UPI PIN ${MASK.pin}`);
    assert.equal(maskSensitiveText("PIN: 4321"), `PIN: ${MASK.pin}`);
    assert.equal(maskSensitiveText("Temporary password: Abc12345!"), `Temporary password: ${MASK.password}`);
    assert.equal(maskSensitiveText('password is "s3cr3t-pw"'), `password is "${MASK.password}"`);
});

test("is idempotent", () => {
    const inputs = [
        "Card 4111 1111 1111 1111, CVV 123, OTP is 482913, PIN: 4321, password: Hunter2!!",
        "Visa 4012888888881881",
        "nothing to see 12345",
    ];
    for (const i of inputs) {
        const once = maskSensitiveText(i);
        assert.equal(maskSensitiveText(once), once);
        assert.equal(maskElementDescription(once), maskElementDescription(maskElementDescription(once)));
    }
});

test("element descriptions: values of sensitive fields are masked", () => {
    assert.equal(
        maskElementDescription('input[type=text] "Card number" value="4111 1111 1111 1111"'),
        `input[type=text] "Card number" value="${MASK.card}"`,
    );
    assert.equal(
        maskElementDescription('input[type=tel] "CVC" value="123"'),
        `input[type=tel] "CVC" value="${MASK.cvc}"`,
    );
    assert.equal(
        maskElementDescription('input[type=text] "otp" value="482913"'),
        `input[type=text] "otp" value="${MASK.otp}"`,
    );
    // Flagged by the page scan even though the description has no keyword.
    assert.equal(
        maskElementDescription('input[type=text] "Field 3" value="hunter2"', "password"),
        `input[type=text] "Field 3" value="${MASK.password}"`,
    );
    // A value that is itself a card number, in an unnamed field.
    assert.equal(
        maskElementDescription('input[type=text] (icon) value="5555555555554444"'),
        `input[type=text] (icon) value="${MASK.card}"`,
    );
    // Quotes inside the value don't leak the rest of it.
    assert.equal(
        maskElementDescription('input[type=text] "x" value="ab"cd" (disabled)', "pin"),
        `input[type=text] "x" value="${MASK.pin}" (disabled)`,
    );
    // Ordinary fields keep their values; postal PIN code stays.
    const keep = [
        'input[type=email] "Email" value="alice@example.com"',
        'input[type=text] "Pincode" value="560001"',
        'input[type=text] "Search" value="iphone 15 pro"',
        'select "Quantity" selected="2"',
        'button "Place your order"',
    ];
    for (const k of keep) assert.equal(maskElementDescription(k), k, k);
});

test("maskElementDescriptions uses the scan's label kinds", () => {
    const els = [
        { label: "1", description: 'input[type=text] "Name" value="Alice"', x: 0 },
        { label: "2", description: 'input[type=text] "Field" value="999"', x: 1 },
    ];
    const out = maskElementDescriptions(els, new Map([["2", "card_cvc" as const]]));
    assert.equal(out[0].description, els[0].description);
    assert.equal(out[1].description, `input[type=text] "Field" value="${MASK.cvc}"`);
    assert.equal(out[1].x, 1);
    assert.notEqual(out, els);
});

test("maskFieldValue", () => {
    assert.equal(maskFieldValue("1234", "pin"), MASK.pin);
    assert.equal(maskFieldValue("4111111111111111"), MASK.card);
    assert.equal(maskFieldValue("hello"), "hello");
    assert.equal(maskFieldValue(""), "");
});
