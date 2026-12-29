import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { buildMessages, postLlm, readCompletion, resetWorkerCapabilities } from "../llm";
import {
    checklistNudge,
    appendAssistant, appendObservation, appendTask, appendToolResult, appendUserNote, applyCompaction, closeOpenTurn,
    compactionCut, createTranscript, fallbackSummary, formatChecklist, historySize, INTERRUPTED_RESULT, isTranscript,
    latestObservation, normalizeChecklist, NOT_STARTED_RESULT, openToolCalls, renderForSummary, tasksOf, toLlmMessages,
    uniqueCallIds, type AgentTranscript,
} from "../transcript";

const SYSTEM = "You are a browser agent. (static prompt + tips)";

/** One model turn as the agent loop records it: observation, assistant reply with calls, a result per call. */
function turn(t: AgentTranscript, step: number, calls: { id: string; name: string; result?: string }[], image?: string) {
    appendObservation(t, `The page now:\nCurrent URL: https://shop.test/${step}\nPage snapshot: [1] button "Buy" … step ${step}`, `[Earlier page view omitted. It showed https://shop.test/${step}.]`, image);
    appendAssistant(t, "", calls.map(c => ({ id: c.id, name: c.name, arguments: JSON.stringify({ label: "1" }) })), [{ type: "reasoning.encrypted", data: `blob${step}` }]);
    for (const c of calls) if (c.result !== undefined) appendToolResult(t, c.id, c.name, c.result);
}

/** The request body's messages for the agent's next call. */
const request = (t: AgentTranscript) => buildMessages(toLlmMessages(t, SYSTEM));

test("native message shapes: assistant tool_calls with ids, one tool message per call, reasoning passed back", () => {
    const t = createTranscript();
    appendTask(t, `User task: "buy milk"`);
    turn(t, 1, [{ id: "call_a", name: "click", result: "done (element: button \"Buy\")" }, { id: "call_b", name: "wait", result: "waited 2s" }]);
    appendObservation(t, "The page now: step 2", "[omitted 2]");
    const msgs = request(t) as any[];
    assert.deepEqual(msgs.map(m => m.role), ["system", "user", "user", "assistant", "tool", "tool", "user"]);
    const assistant = msgs[3];
    assert.equal(assistant.content, null);
    assert.deepEqual(assistant.tool_calls, [
        { id: "call_a", type: "function", function: { name: "click", arguments: "{\"label\":\"1\"}" } },
        { id: "call_b", type: "function", function: { name: "wait", arguments: "{\"label\":\"1\"}" } },
    ]);
    assert.deepEqual(assistant.reasoning_details, [{ type: "reasoning.encrypted", data: "blob1" }]);
    assert.deepEqual(msgs[4], { role: "tool", tool_call_id: "call_a", content: "done (element: button \"Buy\")" });
    assert.deepEqual(msgs[5], { role: "tool", tool_call_id: "call_b", content: "waited 2s" });
    // Every tool call has exactly one matching result.
    const ids = msgs.flatMap(m => m.tool_calls?.map((c: any) => c.id) ?? []);
    assert.deepEqual(msgs.filter(m => m.role === "tool").map(m => m.tool_call_id), ids);
});

test("rule 1: only the newest observation is in full; older ones become their placeholder once, images dropped", () => {
    const t = createTranscript();
    appendTask(t, "task");
    turn(t, 1, [{ id: "c1", name: "click", result: "ok" }], "data:image/png;base64,AAA");
    turn(t, 2, [{ id: "c2", name: "click", result: "ok" }]);
    appendObservation(t, "The page now: step 3", "[omitted 3]", "data:image/png;base64,BBB");
    const observations = t.messages.filter(m => m.role === "user" && m.kind === "observation") as any[];
    assert.deepEqual(observations.map(o => o.content), [
        "[Earlier page view omitted. It showed https://shop.test/1.]",
        "[Earlier page view omitted. It showed https://shop.test/2.]",
        "The page now: step 3",
    ]);
    assert.deepEqual(observations.map(o => !!o.omitted), [true, true, false]);
    assert.equal(observations[0].image, undefined);
    assert.equal(latestObservation(t), "The page now: step 3");
    const msgs = request(t) as any[];
    const images = msgs.flatMap(m => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "image_url") : []);
    assert.deepEqual(images.map((p: any) => p.image_url.url), ["data:image/png;base64,BBB"]);
    // The image is part of the newest observation message itself.
    assert.equal(msgs[msgs.length - 1].content[1].type, "image_url");
});

test("caching: exactly one system message, byte-identical across steps of a run and across runs and sessions", () => {
    const systems: string[] = [];
    const record = (t: AgentTranscript) => {
        const msgs = request(t) as any[];
        assert.equal(msgs.filter(m => m.role === "system").length, 1, "exactly one system message");
        assert.equal(msgs[0].role, "system");
        systems.push(JSON.stringify(msgs[0]));
    };
    const a = createTranscript();
    appendTask(a, `User task: "first"`);
    appendObservation(a, "step 1 with notes and checklist", "[o1]");
    record(a);
    appendAssistant(a, "", [{ id: "x1", name: "plan", arguments: "{}" }]);
    appendToolResult(a, "x1", "plan", "checklist saved");
    appendUserNote(a, "notice", "Your last actions seem to repeat…");
    appendObservation(a, "step 2, a different page, mode, scroll, tabs", "[o2]", "data:image/png;base64,QQ");
    record(a);
    // A follow-up run in the same conversation, and another conversation altogether.
    appendTask(a, "New message from the user in this conversation: \"also eggs\"");
    appendObservation(a, "step 3", "[o3]");
    record(a);
    const b = createTranscript();
    appendTask(b, `User task: "something else"`);
    appendObservation(b, "other session step 1", "[o]");
    record(b);
    assert.equal(new Set(systems).size, 1);
    assert.deepEqual(JSON.parse(systems[0]), { role: "system", content: [{ type: "text", text: SYSTEM, cache_breakpoint: true }] });
});

test("caching: each request repeats the previous one up to its stable hint byte for byte (append-only prefix)", () => {
    const t = createTranscript();
    appendTask(t, "task");
    let previous: any[] | null = null;
    for (let step = 1; step <= 5; step++) {
        appendObservation(t, `The page now: step ${step}`, `[omitted ${step}]`);
        const msgs = request(t) as any[];
        // The hint sits on the system prompt and on the last user message before the newest observation.
        const hinted = msgs.map((m, i) => (Array.isArray(m.content) && m.content.some((p: any) => p.cache_breakpoint)) ? i : -1).filter(i => i >= 0);
        assert.equal(hinted[0], 0);
        assert.ok(hinted.length <= 2);
        if (previous) {
            const prevHint = previous.map((m, i) => (Array.isArray(m.content) && m.content.some((p: any) => p.cache_breakpoint)) ? i : -1).filter(i => i >= 0).pop()!;
            // Hints aside (they move forward), everything up to the previous request's hint is unchanged.
            const strip = (m: any) => JSON.stringify(m, (k, v) => k === "cache_breakpoint" ? undefined : v);
            for (let i = 0; i <= prevHint; i++) assert.equal(strip(msgs[i]), strip(previous[i]), `message ${i} at step ${step}`);
        }
        previous = msgs;
        appendAssistant(t, "", [{ id: `c${step}`, name: "click", arguments: "{}" }]);
        appendToolResult(t, `c${step}`, "click", "ok");
    }
});

test("interrupted step: the running call is marked interrupted, later ones not run; the turn is closed once", () => {
    const t = createTranscript();
    appendTask(t, "task");
    appendObservation(t, "page", "[o]");
    appendAssistant(t, "", [
        { id: "a", name: "fill", arguments: "{}" },
        { id: "b", name: "click", arguments: "{}" },
        { id: "c", name: "wait", arguments: "{}" },
    ]);
    appendToolResult(t, "a", "fill", "field now holds \"x\"");
    t.runningCallId = "b"; // The error hit while "b" ran.
    assert.deepEqual(openToolCalls(t).map(c => c.id), ["b", "c"]);
    assert.equal(closeOpenTurn(t), 2);
    const results = t.messages.filter(m => m.role === "tool") as any[];
    assert.deepEqual(results.map(r => [r.toolCallId, r.content]), [["a", "field now holds \"x\""], ["b", INTERRUPTED_RESULT], ["c", NOT_STARTED_RESULT]]);
    assert.equal(t.runningCallId, undefined);
    assert.equal(closeOpenTurn(t), 0);
    assert.match(INTERRUPTED_RESULT, /may or may not have happened, check the page before repeating it/);
});

test("a recorded result clears the running call; a closed turn has no open calls", () => {
    const t = createTranscript();
    appendAssistant(t, "", [{ id: "a", name: "click", arguments: "{}" }]);
    t.runningCallId = "a";
    appendToolResult(t, "a", "click", "");
    assert.equal(t.runningCallId, undefined);
    assert.equal((t.messages[1] as any).content, "done");
    appendUserNote(t, "notice", "nudge");
    assert.deepEqual(openToolCalls(t), []);
});

test("call ids a provider repeats (or leaves out) are made unique within the transcript", () => {
    const t = createTranscript();
    appendAssistant(t, "", [{ id: "call_0", name: "click", arguments: "{}" }]);
    appendToolResult(t, "call_0", "click", "ok");
    const ids = uniqueCallIds(t, [{ id: "call_0", name: "a", arguments: "" }, { id: "call_0", name: "b", arguments: "" }, { id: "z", name: "c", arguments: "" }]).map(c => c.id);
    assert.equal(new Set([...ids, "call_0"]).size, 4);
    assert.equal(ids[2], "z");
});

test("rule 2: compaction triggers past the size limit, keeps the last turns verbatim and the requests word for word", () => {
    const t = createTranscript();
    appendTask(t, `User task: "find the cheapest kettle"`);
    for (let step = 1; step <= 12; step++) {
        turn(t, step, [{ id: `c${step}`, name: "click", result: `result ${step} ${"x".repeat(500)}` }]);
    }
    appendObservation(t, "The page now: newest " + "y".repeat(20_000), "[o]");
    // The newest full observation doesn't count: it's replaced every step anyway.
    const size = historySize(t);
    assert.ok(size > 6000 && size < 20_000, String(size));
    const cut = compactionCut(t, 4);
    assert.ok(cut !== null);
    // The kept part starts at a user message and keeps the last 4 turns with their results.
    assert.equal(t.messages[cut!].role, "user");
    const keptAssistants = t.messages.slice(cut!).filter(m => m.role === "assistant").length;
    assert.equal(keptAssistants, 4);
    const before = t.messages.length;
    applyCompaction(t, cut!, "Looked at kettles; cheapest so far is K1 at $10.");
    assert.equal(t.messages.length, before - cut! + 1);
    const summary = t.messages[0] as any;
    assert.equal(summary.kind, "summary");
    assert.match(summary.content, /find the cheapest kettle/);
    assert.match(summary.content, /cheapest so far is K1/);
    assert.equal(t.compactions, 1);
    assert.ok(historySize(t) < size);
    // Still valid: every kept tool call has its result, and the message order is native.
    const msgs = request(t) as any[];
    assert.deepEqual(msgs.slice(0, 3).map(m => m.role), ["system", "user", "user"]);
    const callIds = msgs.flatMap(m => m.tool_calls?.map((c: any) => c.id) ?? []);
    assert.deepEqual(msgs.filter(m => m.role === "tool").map(m => m.tool_call_id), callIds);
    // A follow-up request counts as one, so it isn't framed as the first task.
    assert.deepEqual(tasksOf(t.messages), []);
});

test("compaction: too short a history isn't cut; the code-written summary lists the steps", () => {
    const t = createTranscript();
    appendTask(t, "task");
    turn(t, 1, [{ id: "c1", name: "click", result: "ok" }]);
    assert.equal(compactionCut(t, 4), null);
    const text = fallbackSummary(t.messages);
    assert.match(text, /click .* → ok/);
    assert.match(renderForSummary(t.messages), /AGENT: click/);
});

test("checklist: formatting and clean-up", () => {
    assert.equal(formatChecklist([{ text: "Find kettle", done: true }, { text: "Add to cart", done: false }]), "[x] 1. Find kettle\n[ ] 2. Add to cart");
    assert.equal(formatChecklist([]), "");
    const items = normalizeChecklist([{ text: "  a  b ", done: true }, { text: "   ", done: false }, ...Array.from({ length: 30 }, (_, i) => ({ text: `item ${i}`, done: false }))]);
    assert.deepEqual(items[0], { text: "a b", done: true });
    assert.equal(items.length, 20);
});

test("the transcript is plain JSON: it survives a round trip and is recognised", () => {
    const t = createTranscript();
    appendTask(t, "task");
    turn(t, 1, [{ id: "c1", name: "click", result: "ok" }]);
    t.notes = "code: 1234";
    t.checklist = [{ text: "a", done: false }];
    const copy = JSON.parse(JSON.stringify(t));
    assert.deepEqual(copy, t);
    assert.ok(isTranscript(copy));
    assert.ok(!isTranscript({ messages: [] }));
});

// ── End to end through postLlm with a fake fetch ─────────────────────────────

beforeEach(() => resetWorkerCapabilities());

test("the agent request body carries the native transcript and reads back calls and reasoning", async () => {
    const bodies: any[] = [];
    const reply = {
        choices: [{ message: {
            role: "assistant", content: null,
            tool_calls: [{ id: "call_9", type: "function", function: { name: "plan", arguments: "{\"items\":[\"a\"]}" } }],
            reasoning_details: [{ type: "reasoning.encrypted", data: "zzz" }],
        } }],
    };
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        if (url.endsWith("/capabilities")) return new Response(JSON.stringify({ cacheHints: true, roles: ["agent"] }));
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const t = createTranscript();
    appendTask(t, "task");
    appendObservation(t, "page 1", "[o1]");
    const r1 = readCompletion(await (await postLlm("agent", { messages: buildMessages(toLlmMessages(t, SYSTEM)) }, undefined, { fetchImpl })).json());
    appendAssistant(t, r1.reply, uniqueCallIds(t, r1.toolCalls), r1.reasoningDetails);
    appendToolResult(t, "call_9", "plan", "checklist saved");
    appendObservation(t, "page 2", "[o2]");
    await postLlm("agent", { messages: buildMessages(toLlmMessages(t, SYSTEM)) }, undefined, { fetchImpl });

    const second = bodies[1].payload.messages;
    assert.equal(bodies[1].agentRole, "agent");
    assert.deepEqual(second.map((m: any) => m.role), ["system", "user", "user", "assistant", "tool", "user"]);
    assert.deepEqual(second[3].reasoning_details, [{ type: "reasoning.encrypted", data: "zzz" }]);
    assert.equal(second[3].tool_calls[0].id, "call_9");
    assert.equal(second[4].tool_call_id, "call_9");
    // The first request's prefix is unchanged in the second (system + task).
    assert.deepEqual(second[0], bodies[0].payload.messages[0]);
    assert.equal(JSON.stringify(second[1].content[0].text), JSON.stringify(bodies[0].payload.messages[1].content[0].text));
    // The old observation is its placeholder now.
    assert.equal(second[2].content[0].text, "[o1]");
});

test("checklistNudge: only for a checklist with open items that has gone unupdated for a few turns", () => {
    const open = [{ text: "a", done: true }, { text: "b", done: false }];
    assert.equal(checklistNudge(open, 2), "");
    assert.match(checklistNudge(open, 3), /haven't updated your checklist for 3 steps/);
    assert.equal(checklistNudge([], 9), "");
    assert.equal(checklistNudge([{ text: "a", done: true }], 9), "");
});
