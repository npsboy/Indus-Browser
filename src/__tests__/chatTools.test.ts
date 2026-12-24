import { test } from "node:test";
import assert from "node:assert/strict";
import {
    assistantToolCallMessage,
    parseToolArguments,
    readStreamDelta,
    runChatToolCalls,
    splitSseData,
    ToolCallAssembler,
    type ChatTool,
} from "../chatTools";

/** One SSE chunk as OpenRouter sends it. */
const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

test("splitSseData keeps the incomplete line and drops comments and [DONE]", () => {
    const { data, rest } = splitSseData(': OPENROUTER PROCESSING\n\ndata: {"a":1}\r\n\ndata: [DONE]\ndata: {"b"');
    assert.deepEqual(data, ['{"a":1}']);
    assert.equal(rest, 'data: {"b"');
    const next = splitSseData(rest + ':2}\n');
    assert.deepEqual(next.data, ['{"b":2}']);
    assert.equal(next.rest, "");
});

test("readStreamDelta reads content, tool calls, finish reason and errors", () => {
    assert.deepEqual(readStreamDelta(JSON.stringify({ choices: [{ delta: { content: "Hi" }, finish_reason: null }] })), { content: "Hi" });
    const calls = [{ index: 0, id: "c1", function: { name: "read_page", arguments: "" } }];
    assert.deepEqual(readStreamDelta(JSON.stringify({ choices: [{ delta: { tool_calls: calls }, finish_reason: "tool_calls" }] })), { toolCalls: calls, finishReason: "tool_calls" });
    assert.deepEqual(readStreamDelta(JSON.stringify({ error: { message: "upstream failed" } })), { error: "upstream failed" });
    assert.equal(readStreamDelta("not json"), null);
});

test("assembles one tool call streamed in fragments, split across network chunks", () => {
    const stream =
        chunk({ role: "assistant", content: "Let me look." }) +
        chunk({ tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "read_page", arguments: "" } }] }) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"fo' } }] }) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'cus":"price"}' } }] }) +
        chunk({}, "tool_calls") +
        "data: [DONE]\n\n";
    // Feed it in awkward 7-byte pieces, as the network might.
    const assembler = new ToolCallAssembler();
    let text = "";
    let buffer = "";
    for (let i = 0; i < stream.length; i += 7) {
        const parts = splitSseData(buffer + stream.slice(i, i + 7));
        buffer = parts.rest;
        for (const data of parts.data) {
            const delta = readStreamDelta(data);
            if (delta?.content) text += delta.content;
            assembler.push(delta?.toolCalls);
        }
    }
    assert.equal(text, "Let me look.");
    assert.deepEqual(assembler.result(), [{ id: "call_abc", name: "read_page", arguments: '{"focus":"price"}' }]);
});

test("assembles parallel tool calls by index, even interleaved", () => {
    const a = new ToolCallAssembler();
    a.push([{ index: 0, id: "a", function: { name: "read_page", arguments: "" } }]);
    a.push([{ index: 1, id: "b", function: { name: "run_browser_task", arguments: '{"task":' } }]);
    a.push([{ index: 0, function: { arguments: "{}" } }]);
    a.push([{ index: 1, function: { arguments: '"buy milk"}' } }]);
    assert.deepEqual(a.result(), [
        { id: "a", name: "read_page", arguments: "{}" },
        { id: "b", name: "run_browser_task", arguments: '{"task":"buy milk"}' },
    ]);
});

test("fragments without an index continue the last call unless a new id starts one", () => {
    const a = new ToolCallAssembler();
    a.push([{ id: "x", function: { name: "read_page", arguments: '{"a"' } }]);
    a.push([{ function: { arguments: ":1}" } }]);
    a.push([{ id: "y", function: { name: "read_page", arguments: "" } }]);
    assert.deepEqual(a.result(), [
        { id: "x", name: "read_page", arguments: '{"a":1}' },
        { id: "y", name: "read_page", arguments: "{}" },
    ]);
});

test("fills missing ids, defaults empty arguments, drops nameless fragments, accepts object arguments", () => {
    const a = new ToolCallAssembler();
    a.push([{ index: 0, function: { name: "read_page" } }]);
    a.push([{ index: 1, function: { arguments: "{}" } }]);
    a.push([{ index: 2, id: "z", function: { name: "read_page", arguments: { focus: "x" } } }]);
    a.push(undefined);
    a.push([null, 3, "junk"] as unknown[]);
    assert.equal(a.size, 2);
    assert.deepEqual(a.result(), [
        { id: "call_0", name: "read_page", arguments: "{}" },
        { id: "z", name: "read_page", arguments: '{"focus":"x"}' },
    ]);
});

test("a name repeated in every fragment is not doubled", () => {
    const a = new ToolCallAssembler();
    a.push([{ index: 0, id: "c", function: { name: "read_page", arguments: "{" } }]);
    a.push([{ index: 0, function: { name: "read_page", arguments: "}" } }]);
    assert.deepEqual(a.result(), [{ id: "c", name: "read_page", arguments: "{}" }]);
});

test("parseToolArguments tolerates bad JSON", () => {
    assert.deepEqual(parseToolArguments('{"a":1}'), { a: 1 });
    assert.deepEqual(parseToolArguments("{oops"), {});
    assert.deepEqual(parseToolArguments("[1,2]"), {});
    assert.deepEqual(parseToolArguments(""), {});
});

test("assistantToolCallMessage and runChatToolCalls build the follow-up messages", async () => {
    const calls = [
        { id: "1", name: "echo", arguments: '{"text":"hi"}' },
        { id: "2", name: "missing", arguments: "{}" },
        { id: "3", name: "boom", arguments: "{}" },
    ];
    assert.deepEqual(assistantToolCallMessage("", calls.slice(0, 1)), {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "1", type: "function", function: { name: "echo", arguments: '{"text":"hi"}' } }],
    });
    const def = (name: string) => ({ type: "function" as const, function: { name, description: name, parameters: { type: "object", properties: {} } } });
    const tools: ChatTool<{ prefix: string }>[] = [
        { definition: def("echo"), run: async (args, ctx) => `${ctx.prefix}${String(args.text)}` },
        { definition: def("boom"), run: async () => { throw new Error("tab closed"); } },
    ];
    assert.deepEqual(await runChatToolCalls(calls, tools, { prefix: ">" }), [
        { role: "tool", tool_call_id: "1", content: ">hi" },
        { role: "tool", tool_call_id: "2", content: 'Error: there is no tool named "missing".' },
        { role: "tool", tool_call_id: "3", content: "Error: tab closed" },
    ]);
});
