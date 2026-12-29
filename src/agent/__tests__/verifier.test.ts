import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVerifierPayload, MAX_VERIFIER_REJECTIONS, parseVerdict, shouldVerify, VERIFY_MIN_CHECKLIST_ITEMS } from "../verifier";

test("the verifier runs only for a checklist of 4+ items or when the approval gate fired", () => {
    assert.equal(VERIFY_MIN_CHECKLIST_ITEMS, 4);
    assert.equal(shouldVerify({ maxChecklistItems: 0, gateFired: false }), false);
    assert.equal(shouldVerify({ maxChecklistItems: 3, gateFired: false }), false);
    assert.equal(shouldVerify({ maxChecklistItems: 4, gateFired: false }), true);
    assert.equal(shouldVerify({ maxChecklistItems: 0, gateFired: true }), true);
    assert.ok(MAX_VERIFIER_REJECTIONS >= 1);
});

test("the verifier's reply is a forced tool call with a schema, not JSON mode", () => {
    const payload = buildVerifierPayload("PROMPT", {
        requests: ["buy milk", "also eggs"],
        checklist: [{ text: "milk", done: true }, { text: "eggs", done: false }],
        notes: "milk added",
        steps: "AGENT: click …",
        page: "Cart: milk",
        answer: "Added milk and eggs.",
    }) as any;
    assert.equal(payload.response_format, undefined);
    assert.equal(payload.tool_choice, "auto"); // forced choices are rejected by Anthropic models via OpenRouter
    const params = payload.tools[0].function.parameters;
    assert.deepEqual(params.required, ["done"]);
    assert.equal(params.properties.done.type, "boolean");
    assert.equal(params.properties.missing.type, "string");
    const user = payload.messages[1].content[0].text as string;
    assert.match(user, /1\. buy milk\n2\. also eggs/);
    assert.match(user, /\[ \] 2\. eggs/);
    assert.match(user, /Cart: milk/);
    assert.match(user, /Added milk and eggs\./);
    assert.equal(payload.messages[0].content[0].cache_breakpoint, true);
});

test("verdicts are read from the tool call; anything unusable is null (the answer is accepted)", () => {
    const reply = (args: string) => ({ choices: [{ message: { tool_calls: [{ id: "v", function: { name: "verdict", arguments: args } }] } }] });
    assert.deepEqual(parseVerdict(reply("{\"done\":true}")), { done: true });
    assert.deepEqual(parseVerdict(reply("{\"done\":false,\"missing\":\"add eggs\"}")), { done: false, missing: "add eggs" });
    assert.equal(parseVerdict(reply("{\"done\":\"maybe\"}")), null);
    assert.equal(parseVerdict(reply("not json")), null);
    assert.equal(parseVerdict({ choices: [{ message: { content: "{\"done\":true}" } }] }), null);
});
