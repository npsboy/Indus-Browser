import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { backoffDelay, buildMessages, onLlmUsage, parseRetryAfter, postLlm, readCompletion, resetWorkerCapabilities } from "../llm";

type Call = { url: string; body?: any };

/** A fake fetch: /capabilities answers `caps` (null = 404, old Worker); /llm answers the queued responses in order. */
function fakeFetch(caps: object | null, queue: Array<Response | Error | "hang">) {
    const calls: Call[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
        if (url.endsWith("/capabilities")) {
            return caps ? new Response(JSON.stringify(caps), { status: 200 }) : new Response("Not Found", { status: 404 });
        }
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        const next = queue.shift();
        if (!next) throw new Error("no more responses queued");
        if (next === "hang") {
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            });
        }
        if (next instanceof Error) throw next;
        return next;
    }) as unknown as typeof fetch;
    return { impl, calls };
}

const CURRENT = { cacheHints: true, roles: ["agent", "agent_strong", "verifier"] };
const noSleep = async () => {};

beforeEach(() => resetWorkerCapabilities());

test("retries 429/5xx and network errors, then succeeds", async () => {
    const { impl, calls } = fakeFetch(CURRENT, [new Response("", { status: 503 }), new TypeError("fetch failed"), new Response("{}", { status: 429 }), new Response("ok", { status: 200 })]);
    const retries: string[] = [];
    const res = await postLlm("agent", { messages: [] }, undefined, { fetchImpl: impl, sleep: noSleep, onRetry: (i) => retries.push(i.reason) });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 4);
    assert.equal(retries.length, 3);
});

test("does not retry other 4xx", async () => {
    const { impl, calls } = fakeFetch(CURRENT, [new Response("bad", { status: 400 })]);
    const res = await postLlm("agent", {}, undefined, { fetchImpl: impl, sleep: noSleep });
    assert.equal(res.status, 400);
    assert.equal(calls.length, 1);
});

test("gives up after the max tries, returning the last retryable response", async () => {
    const { impl, calls } = fakeFetch(CURRENT, [1, 2, 3, 4].map(() => new Response("", { status: 500 })));
    const res = await postLlm("agent", {}, undefined, { fetchImpl: impl, sleep: noSleep, maxTries: 4 });
    assert.equal(res.status, 500);
    assert.equal(calls.length, 4);
});

test("a header timeout is retried", async () => {
    const { impl, calls } = fakeFetch(CURRENT, ["hang", new Response("ok")]);
    const res = await postLlm("agent", {}, undefined, { fetchImpl: impl, sleep: noSleep, attemptTimeoutMs: 20 });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
});

test("abort (Stop/Pause) is immediate and never retried, also during backoff", async () => {
    const controller = new AbortController();
    const { impl, calls } = fakeFetch(CURRENT, [new Response("", { status: 503 }), new Response("ok")]);
    const sleep = (_ms: number, signal?: AbortSignal) => new Promise<void>((_r, reject) => {
        controller.abort();
        reject(signal?.reason);
    });
    await assert.rejects(postLlm("agent", {}, controller.signal, { fetchImpl: impl, sleep }), (e: any) => e?.name === "AbortError");
    assert.equal(calls.length, 1);
});

test("honours Retry-After", () => {
    assert.equal(parseRetryAfter("7"), 7000);
    assert.equal(parseRetryAfter(null), undefined);
    assert.equal(backoffDelay(1, 7000, () => 0), 7000);
    assert.equal(backoffDelay(1, 999_999, () => 0), 30_000); // capped
    assert.equal(backoffDelay(1, undefined, () => 1), 1000);
    assert.equal(backoffDelay(10, undefined, () => 1), 8000);
});

test("current Worker: neutral cache hint and new role names go through as is", async () => {
    const { impl, calls } = fakeFetch(CURRENT, [new Response("ok")]);
    const messages = buildMessages([{ role: "system", content: "static", cache: true }, { role: "user", content: "hi" }]);
    await postLlm("agent_strong", { messages }, undefined, { fetchImpl: impl, sleep: noSleep });
    assert.equal(calls[0].body.agentRole, "agent_strong");
    assert.deepEqual(calls[0].body.payload.messages[0].content[0], { type: "text", text: "static", cache_breakpoint: true });
});

test("old Worker (404 on /capabilities): new roles map to old ones, hints become cache_control", async () => {
    const { impl, calls } = fakeFetch(null, [new Response("ok")]);
    const messages = buildMessages([{ role: "system", content: "static", cache: true }]);
    await postLlm("agent_strong", { messages }, undefined, { fetchImpl: impl, sleep: noSleep });
    assert.equal(calls[0].body.agentRole, "supervisor");
    assert.deepEqual(calls[0].body.payload.messages[0].content[0], { type: "text", text: "static", cache_control: { type: "ephemeral" } });
});

// ── readCompletion: several tool calls per reply (PLAN.md 2.5) ─────────────────

test("readCompletion returns every tool call in order, with ids", () => {
    const data = {
        choices: [{
            message: {
                content: "Filling the form.",
                tool_calls: [
                    { id: "call_a", type: "function", function: { name: "fill", arguments: "{\"label\":\"3\",\"text\":\"Ada\"}" } },
                    { id: "call_b", type: "function", function: { name: "click", arguments: "{\"label\":\"9\"}" } },
                    { id: "call_c", type: "function", function: { name: "wait", arguments: "{\"seconds\":2}" } },
                ],
            },
        }],
    };
    const { reply, toolCalls, tool } = readCompletion(data);
    assert.equal(reply, "Filling the form.");
    assert.deepEqual(toolCalls.map(c => [c.id, c.name]), [["call_a", "fill"], ["call_b", "click"], ["call_c", "wait"]]);
    assert.equal(toolCalls[1].arguments, "{\"label\":\"9\"}");
    assert.deepEqual(tool, toolCalls[0]);
});

test("readCompletion: missing ids are generated, object arguments become JSON, nameless entries are dropped", () => {
    const { toolCalls } = readCompletion({
        choices: [{ message: { content: null, tool_calls: [
            { function: { name: "click", arguments: { label: "4" } } },
            { id: "x", function: { arguments: "{}" } },
            { id: "", function: { name: "view", arguments: undefined } },
        ] } }],
    });
    assert.deepEqual(toolCalls, [
        { id: "call_0", name: "click", arguments: "{\"label\":\"4\"}" },
        { id: "call_2", name: "view", arguments: "" },
    ]);
});

test("readCompletion: no tool calls, or no message at all", () => {
    assert.deepEqual(readCompletion({ choices: [{ message: { content: "I can't." } }] }), { reply: "I can't.", toolCalls: [], tool: null });
    assert.deepEqual(readCompletion(null), { reply: "", toolCalls: [], tool: null });
});

test("usage listeners hear once per request, with the final response's usage (not the retried attempts)", async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 };
    const json = { "content-type": "application/json" };
    const { impl } = fakeFetch(CURRENT, [
        new Response(JSON.stringify({ usage: { cost: 99 } }), { status: 502, headers: json }),
        new Response(JSON.stringify({ usage }), { status: 200, headers: json }),
    ]);
    const heard: any[] = [];
    const off = onLlmUsage((e) => heard.push(e));
    try {
        const res = await postLlm("agent", {}, undefined, { fetchImpl: impl, sleep: noSleep });
        assert.deepEqual(await res.json(), { usage }); // the caller's body is untouched
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(heard.length, 1);
        assert.deepEqual(heard[0], { role: "agent", ok: true, status: 200, usage });
    } finally {
        off();
    }
});

// ── buildMessages: native transcript messages (PLAN.md 2.1) ─────────────────────

test("buildMessages never merges messages into the system message", () => {
    const out = buildMessages([
        { role: "system", content: "static", cache: true },
        { role: "system", content: "per-step text" },
        { role: "user", content: "hi" },
    ]) as any[];
    assert.equal(out.length, 3);
    assert.deepEqual(out[0], { role: "system", content: [{ type: "text", text: "static", cache_breakpoint: true }] });
    assert.deepEqual(out[1], { role: "system", content: [{ type: "text", text: "per-step text" }] });
});

test("buildMessages: assistant tool calls with reasoning, tool results, a user image with the hint on its last part", () => {
    const out = buildMessages([
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "click", arguments: "" }], reasoningDetails: [{ type: "reasoning.summary", summary: "s" }] },
        { role: "tool", toolCallId: "c1", content: "ok" },
        { role: "user", content: "page", image: "data:image/png;base64,AA", cache: true },
        { role: "assistant", content: "plain text reply" },
    ]) as any[];
    assert.deepEqual(out[0], {
        role: "assistant", content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "click", arguments: "{}" } }],
        reasoning_details: [{ type: "reasoning.summary", summary: "s" }],
    });
    assert.deepEqual(out[1], { role: "tool", tool_call_id: "c1", content: "ok" });
    assert.deepEqual(out[2].content, [{ type: "text", text: "page" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" }, cache_breakpoint: true }]);
    assert.deepEqual(out[3], { role: "assistant", content: "plain text reply" });
});

test("readCompletion returns reasoning_details when the provider sends them", () => {
    const details = [{ type: "reasoning.encrypted", data: "x" }];
    assert.deepEqual(readCompletion({ choices: [{ message: { content: null, reasoning_details: details, tool_calls: [] } }] }).reasoningDetails, details);
    assert.equal(readCompletion({ choices: [{ message: { content: "x", reasoning_details: [] } }] }).reasoningDetails, undefined);
});
