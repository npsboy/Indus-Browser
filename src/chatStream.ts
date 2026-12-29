// One streamed chat reply with tool calls (role "conversant"), shared by the full-page Chat
// tab's `chat-request-stream` and the sidebar conversations main runs (main.ts). The model
// may call chat tools (chatTools.ts table): their calls are assembled from the stream, run,
// and sent back with the results for another round, up to MAX_CHAT_TOOL_ROUNDS. A tool that
// ends the turn (run_browser_task) stops it there: the agent answers from then on.
import { postLlm, type AgentRole } from "./agent/llm";
import { assistantToolCallMessage, MAX_CHAT_TOOL_ROUNDS, readStreamDelta, runChatToolCallsDetailed, splitSseData, ToolCallAssembler, type ChatTool } from "./chatTools";

export type ChatStreamResult =
    | { error: false; text: string; endedByTool: boolean }
    | { error: true; status: number; text: string };

export type ChatStreamOptions<Ctx> = {
    role: AgentRole;
    /** The request body without tools (messages, stream flag, ...). */
    body: { messages: unknown[] } & Record<string, unknown>;
    tools: ChatTool<Ctx>[];
    ctx: Ctx;
    /** Each piece of reply text as it arrives. */
    onDelta: (delta: string) => void;
    /** False once nobody is listening any more (the window closed): no further rounds. */
    stillWanted?: () => boolean;
    signal?: AbortSignal;
};

export async function streamChatReply<Ctx>(options: ChatStreamOptions<Ctx>): Promise<ChatStreamResult> {
    const { role, body: base, tools, ctx, signal } = options;
    const stillWanted = options.stillWanted ?? (() => true);
    // Assistant tool-call messages and tool results from earlier rounds.
    const followUps: unknown[] = [];
    let sentText = false;
    let allText = "";

    for (let round = 0; ; round++) {
        const canCall = tools.length > 0 && round < MAX_CHAT_TOOL_ROUNDS;
        const body: Record<string, unknown> = { ...base, messages: [...base.messages, ...followUps] };
        if (tools.length) {
            // Kept on the last round (earlier tool calls need their definitions), but no more calls.
            body.tools = tools.map((t) => t.definition);
            if (!canCall) body.tool_choice = "none";
        }
        const response = await postLlm(role, body, signal);
        if (!response.ok) return { error: true, status: response.status, text: await response.text() };

        let text = "";
        const assembler = new ToolCallAssembler();
        // Text of an earlier round is already on screen; keep the next round's text apart from it.
        const emit = (delta: string) => {
            if (!text && sentText) {
                options.onDelta("\n\n");
                allText += "\n\n";
            }
            text += delta;
            allText += delta;
            sentText = true;
            options.onDelta(delta);
        };

        const contentType = response.headers.get("content-type") || "";
        if (!response.body || !contentType.includes("text/event-stream")) {
            // Not a stream after all: one JSON completion.
            const message = (await response.json())?.choices?.[0]?.message;
            if (typeof message?.content === "string" && message.content) emit(message.content);
            assembler.push(message?.tool_calls);
        } else {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            let streamError = "";
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                const parts = splitSseData(buffer + decoder.decode(value, { stream: true }));
                buffer = parts.rest;
                for (const data of parts.data) {
                    const delta = readStreamDelta(data);
                    if (!delta) continue;
                    if (delta.content) emit(delta.content);
                    assembler.push(delta.toolCalls);
                    if (delta.error) streamError = delta.error;
                }
            }
            if (streamError && !assembler.size && !text) return { error: true, status: 0, text: streamError };
        }

        const calls = assembler.result();
        if (!calls.length || !canCall) return { error: false, text: allText, endedByTool: false };
        const { messages, endTurn } = await runChatToolCallsDetailed(calls, tools, ctx);
        if (endTurn) return { error: false, text: allText, endedByTool: true };
        followUps.push(assistantToolCallMessage(text, calls), ...messages);
        if (!stillWanted()) return { error: false, text: allText, endedByTool: false };
    }
}
