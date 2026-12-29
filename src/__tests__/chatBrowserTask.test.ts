import test from "node:test";
import assert from "node:assert/strict";
import { runBrowserTaskTool } from "../chatBrowserTask";
import { runChatToolCallsDetailed } from "../chatTools";
import type { ChatToolContext } from "../chatReadPage";

function ctx(start?: (task: string) => string): ChatToolContext {
    return {
        shell: {} as Electron.WebContents,
        activeTab: null,
        incognito: false,
        mode: "balanced",
        requestApproval: async () => "deny",
        ...(start ? { startBrowserTask: start } : {}),
    };
}

test("run_browser_task hands the task over and ends the chat turn", async () => {
    const started: string[] = [];
    const call = { id: "c1", name: "run_browser_task", arguments: JSON.stringify({ task: "  Book a table for two at 8pm  " }) };
    const result = await runChatToolCallsDetailed([call], [runBrowserTaskTool], ctx(task => { started.push(task); return "started"; }));
    assert.deepEqual(started, ["Book a table for two at 8pm"]);
    assert.equal(result.endTurn, true);
    assert.deepEqual(result.messages, [{ role: "tool", tool_call_id: "c1", content: "started" }]);
});

test("run_browser_task without a task, or where the agent can't run, is fed back and the turn goes on", async () => {
    const empty = await runChatToolCallsDetailed([{ id: "a", name: "run_browser_task", arguments: "{}" }], [runBrowserTaskTool], ctx(() => "started"));
    assert.equal(empty.endTurn, false);
    assert.match(empty.messages[0].content, /^Error/);
    const unavailable = await runChatToolCallsDetailed([{ id: "b", name: "run_browser_task", arguments: '{"task":"x"}' }], [runBrowserTaskTool], ctx());
    assert.equal(unavailable.endTurn, false);
    assert.match(unavailable.messages[0].content, /isn't available/);
});
