import { test } from "node:test";
import assert from "node:assert/strict";
import {
    approvalNeeded,
    classifySensitiveAction,
    isStateChangingAction,
    pageShareApprovalNeeded,
    parseApprovalMode,
    sensitiveFieldKind,
    type ApprovalMode,
} from "../sensitiveAction";
import { detectSensitivePage } from "../sensitivePage";

const ordinaryPage = detectSensitivePage({ url: "https://shop.example.com/product/42" });
const checkoutPage = detectSensitivePage({ url: "https://shop.example.com/checkout" });
const MODES: ApprovalMode[] = ["strict", "balanced", "autonomous"];

test("state-changing vs read-only", () => {
    for (const tool of ["click", "agent:click", "fill", "type", "select_option", "navigate", "new_tab", "dom_manipulation", "submit", "close_tab", "something_new"]) {
        assert.ok(isStateChangingAction({ tool }), tool);
    }
    for (const tool of ["scroll", "wait", "read_page", "write_notes", "read_notes", "final_answer", "request_screenshot", "view", "get_tips", "agent:scroll"]) {
        assert.equal(isStateChangingAction({ tool }), false, tool);
    }
    assert.equal(isStateChangingAction({ tool: "keypress", key: "Tab" }), false);
    assert.equal(isStateChangingAction({ tool: "keypress", key: "Escape" }), false);
    assert.equal(isStateChangingAction({ tool: "keypress", key: "ArrowDown" }), false);
    assert.ok(isStateChangingAction({ tool: "keypress", key: "Enter" }));
});

test("sensitive element words", () => {
    const sensitive: Array<[string, string]> = [
        ['button "Place your order"', "critical"],
        ['button "Buy Now"', "critical"],
        ['button "Pay ₹499"', "critical"],
        ['button "Pay with PayPal"', "critical"],
        ['input[type=submit] "Complete purchase"', "critical"],
        ['button "Send money"', "critical"],
        ['button "Delete my account"', "critical"],
        ['button "Change password"', "critical"],
        ['button "Turn off 2-Step Verification"', "critical"],
        ['button "Proceed to checkout"', "elevated"],
        ['button "Delete"', "elevated"],
        ['button "Send"', "elevated"],
        ['button "Subscribe"', "elevated"],
        ['button "Unsubscribe"', "elevated"],
        ['button "Confirm"', "elevated"],
        ['button "Cancel subscription"', "elevated"],
        ['button "Publish"', "elevated"],
    ];
    for (const [description, severity] of sensitive) {
        const c = classifySensitiveAction({ tool: "click", target: { description } });
        assert.equal(c.sensitive, true, description);
        assert.equal(c.severity, severity, description);
        assert.ok(c.reasons.length > 0);
    }
    const routine = [
        'button "Add to cart"',
        'button "Remove from cart"',
        'a "Your orders"',
        'a "Buying guide"',
        'a "Payment methods"',
        'a "Purchase history"',
        'button "Send feedback"',
        'button "Resend code"',
        'button "Send verification code"',
        'button "Cancel"',
        'button "Search"',
        'button "Submit"',
        'a "PayPal"',
        'button "Next"',
        'select "Sort order"',
        'button "Confirm your email"',
    ];
    for (const description of routine) {
        assert.equal(classifySensitiveAction({ tool: "click", target: { description } }).sensitive, false, description);
    }
});

test("typing into secret fields is critical", () => {
    assert.equal(sensitiveFieldKind({ inputType: "password" }), "password");
    assert.equal(sensitiveFieldKind({ autocomplete: "cc-number" }), "card_number");
    assert.equal(sensitiveFieldKind({ autocomplete: "one-time-code" }), "otp");
    assert.equal(sensitiveFieldKind({ name: "cardNumber" }), "card_number");
    assert.equal(sensitiveFieldKind({ placeholder: "CVV" }), "card_cvc");
    assert.equal(sensitiveFieldKind({ name: "pincode" }), null);
    assert.equal(sensitiveFieldKind({ label: "PIN code" }), null);
    assert.equal(sensitiveFieldKind({ label: "Enter UPI PIN" }), "pin");
    assert.equal(sensitiveFieldKind({ description: 'input[type=password] "Password"' }), "password");
    assert.equal(sensitiveFieldKind({ description: 'input[type=text] "Search" value="password manager"' }), null);

    const c = classifySensitiveAction({ tool: "fill", target: { description: 'input[type=password] "Password"' }, text: "x" });
    assert.equal(c.severity, "critical");
    const card = classifySensitiveAction({ tool: "type", text: "4111 1111 1111 1111" });
    assert.equal(card.severity, "critical");
    assert.equal(classifySensitiveAction({ tool: "fill", target: { description: 'input[type=text] "Search"' }, text: "headphones" }).sensitive, false);
});

test("navigation to sensitive URLs", () => {
    const c = classifySensitiveAction({ tool: "navigate", destinationUrl: "https://example.com/checkout" });
    assert.equal(c.severity, "critical");
    assert.equal(classifySensitiveAction({ tool: "navigate", destinationUrl: "https://example.com/products" }).sensitive, false);
});

test("plain submit is sensitive only with sensitive fields or on a sensitive page", () => {
    assert.equal(classifySensitiveAction({ tool: "click", target: { description: 'button "Submit"', formHasSensitiveFields: true } }).severity, "critical");
    assert.equal(classifySensitiveAction({ tool: "click", target: { description: 'button "Continue"' } }, checkoutPage).severity, "elevated");
    assert.equal(classifySensitiveAction({ tool: "keypress", key: "Enter" }, ordinaryPage).sensitive, false);
});

test("model risk flag", () => {
    assert.equal(classifySensitiveAction({ tool: "click", target: { description: 'button "Next"' }, risk: true }).severity, "elevated");
    assert.equal(classifySensitiveAction({ tool: "click", target: { description: 'button "Next"' }, risk: "high" }).severity, "elevated");
    assert.equal(classifySensitiveAction({ tool: "click", target: { description: 'button "Next"' }, risk: "low" }).sensitive, false);
});

test("approvalNeeded: Strict asks for every state-changing action, never for read-only ones", () => {
    assert.ok(approvalNeeded("strict", { tool: "click", target: { description: 'a "Home"' }, page: ordinaryPage }).needed);
    assert.ok(approvalNeeded("strict", { tool: "navigate", destinationUrl: "https://example.com/" }).needed);
    assert.ok(approvalNeeded("strict", { tool: "fill", target: { description: 'input "Search"' } }).needed);
    for (const tool of ["scroll", "wait", "read_page", "write_notes"]) {
        for (const mode of MODES) assert.equal(approvalNeeded(mode, { tool, incognito: true, page: checkoutPage }).needed, false, `${mode} ${tool}`);
    }
});

test("approvalNeeded: Balanced asks only for sensitive actions", () => {
    assert.equal(approvalNeeded("balanced", { tool: "click", target: { description: 'a "Home"' }, page: ordinaryPage }).needed, false);
    assert.ok(approvalNeeded("balanced", { tool: "click", target: { description: 'button "Delete"' }, page: ordinaryPage }).needed);
    assert.ok(approvalNeeded("balanced", { tool: "click", target: { description: 'button "Next"' }, risk: true }).needed);
});

test("approvalNeeded: Autonomous never asks for routine actions, but always-on rules still apply", () => {
    const routine = approvalNeeded("autonomous", { tool: "click", target: { description: 'button "Delete"' }, page: ordinaryPage });
    assert.equal(routine.needed, false); // elevated only
    assert.equal(approvalNeeded("autonomous", { tool: "click", target: { description: 'button "Next"' }, risk: true }).needed, false);

    const incognito = approvalNeeded("autonomous", { tool: "click", target: { description: 'a "Home"' }, incognito: true });
    assert.ok(incognito.needed && incognito.alwaysOn);

    const onCheckout = approvalNeeded("autonomous", { tool: "click", target: { description: 'button "Use this address"' }, page: checkoutPage });
    assert.ok(onCheckout.needed && onCheckout.alwaysOn);
    assert.ok(onCheckout.reasons.some(r => r.startsWith("sensitive page")));

    const buy = approvalNeeded("autonomous", { tool: "click", target: { description: 'button "Buy Now"' }, page: ordinaryPage });
    assert.ok(buy.needed && buy.alwaysOn);

    const nav = approvalNeeded("autonomous", { tool: "navigate", destinationUrl: "https://shop.example.com/checkout" });
    assert.ok(nav.needed);

    // Leaving a sensitive page is fine.
    assert.equal(approvalNeeded("autonomous", { tool: "navigate", destinationUrl: "https://www.google.com/", page: checkoutPage }).needed, false);
});

test("pageShareApprovalNeeded (chat read_page)", () => {
    assert.ok(pageShareApprovalNeeded("strict", { url: "https://example.com/", page: ordinaryPage }).needed);
    assert.equal(pageShareApprovalNeeded("balanced", { url: "https://example.com/", page: ordinaryPage }).needed, false);
    assert.equal(pageShareApprovalNeeded("autonomous", { url: "https://example.com/", page: ordinaryPage }).needed, false);
    for (const mode of MODES) {
        assert.ok(pageShareApprovalNeeded(mode, { url: "https://example.com/", incognito: true }).needed, mode);
        assert.ok(pageShareApprovalNeeded(mode, { url: "https://shop.example.com/checkout", page: checkoutPage }).needed, mode);
        assert.ok(pageShareApprovalNeeded(mode, { url: "chrome://settings" }).needed, mode);
    }
});

test("parseApprovalMode", () => {
    assert.equal(parseApprovalMode("Strict"), "strict");
    assert.equal(parseApprovalMode("nonsense"), "balanced");
    assert.equal(parseApprovalMode(undefined, "autonomous"), "autonomous");
});
