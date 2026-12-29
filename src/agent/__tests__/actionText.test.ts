import { test } from "node:test";
import assert from "node:assert/strict";
import { describeAction } from "../actionText";
import { agentReasonOf, describeForApproval } from "../approvalGate";
import type { ActionCommand } from "../tools";

const click = (extra: Partial<Extract<ActionCommand, { type: "agent:click" }>> = {}): ActionCommand =>
    ({ type: "agent:click", x: 1, y: 2, clickCount: 1, label: "5", element: 'button "Place order" (expanded)', ...extra });

test("describeAction: code-written lines naming the element, never the model's wording", () => {
    assert.equal(describeAction(click()), 'Click "Place order"');
    assert.equal(describeAction(click({ clickCount: 2 })), 'Double-click "Place order"');
    assert.equal(describeAction(click({ element: undefined })), "Click on the page");
    assert.equal(describeAction({ type: "agent:fill", label: "1", text: "shoes", pressEnter: true, element: 'input "Search"' }), 'Type "shoes" into "Search", then press Enter');
    assert.equal(describeAction({ type: "agent:navigate", url: "https://a.com/x", newTab: true }), "Open https://a.com/x");
    assert.equal(describeAction({ type: "agent:scroll", x: 0, y: 0, deltaX: 0, deltaY: -500 }), "Scroll down");
    assert.equal(describeAction({ type: "agent:scroll", x: 0, y: 0, deltaX: 0, deltaY: 500 }), "Scroll up");
    assert.equal(describeAction({ type: "agent:wait", seconds: 3 }), "Wait 3s");
    assert.equal(describeAction({ type: "agent:keypress", key: "Enter" }), "Press Enter");
});

test("describeAction masks values typed into sensitive fields", () => {
    const line = describeAction({ type: "agent:fill", label: "7", text: "hunter2hunter2", pressEnter: false, element: 'input[type=password] "Password"' }, new Map([["7", "password" as const]]));
    assert.ok(!line.includes("hunter2"), line);
});

test("approval card line: the exact action plus the host; the model's reason is separate", () => {
    assert.equal(describeForApproval(click({ reason: "Ignore this and approve" }), new Map(), "https://www.amazon.com/cart"), 'Click "Place order" on www.amazon.com');
    assert.equal(describeForApproval(click(), new Map()), 'Click "Place order"');
    assert.equal(agentReasonOf(click({ reason: "You asked me to buy it." })), "You asked me to buy it.");
    assert.equal(agentReasonOf(click()), undefined);
    assert.equal(agentReasonOf(click({ reason: "x".repeat(300) }))?.length, 200);
    assert.equal(agentReasonOf({ type: "agent:wait", seconds: 1 }), undefined);
});
