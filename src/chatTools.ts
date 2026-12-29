// Tool calling for the chat model (role "conversant", PLAN.md 1.5 / 2.2). Pure code, no
// Electron: the SSE parsing, the assembly of streamed tool-call fragments, and the small
// table of chat tools the stream loop (chatStream.ts) runs. The tools themselves (read_page,
// run_browser_task) live elsewhere and are registered in that table.

/** A tool call as the OpenAI / OpenRouter API sends it back, assembled from the stream. */
export type ChatToolCall = { id: string; name: string; arguments: string };

/** OpenAI-format function tool definition, as sent in a request's `tools`. */
export type ChatToolDefinition = {
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** A tool result that also ends the chat turn: no further model round (e.g. the agent took over). */
export type ChatToolOutcome = { content: string; endTurn: true };

/** One chat tool: its definition for the model and the code that runs it. `run` returns the tool result text. */
export type ChatTool<Ctx> = {
    definition: ChatToolDefinition;
    run: (args: Record<string, unknown>, ctx: Ctx) => Promise<string | ChatToolOutcome>;
};

/** How many rounds of tool calls one chat reply may use before the model must answer in text. */
export const MAX_CHAT_TOOL_ROUNDS = 4;

/**
 * Splits buffered SSE text into complete `data:` payloads. The last, possibly
 * incomplete line is returned as `rest`, to be prefixed to the next chunk.
 * `[DONE]` and non-data lines (comments like ": OPENROUTER PROCESSING", events) are dropped.
 */
export function splitSseData(buffer: string): { data: string[]; rest: string } {
    const lines = buffer.split("\n");
    const rest = lines.pop() ?? "";
    const data: string[] = [];
    for (const raw of lines) {
        const line = raw.replace(/\r$/, "");
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload && payload !== "[DONE]") data.push(payload);
    }
    return { data, rest };
}

/** The parts of one streamed chunk (`choices[0].delta`) the chat loop cares about. */
export type ChatStreamDelta = { content?: string; toolCalls?: unknown[]; finishReason?: string; error?: string };

/** Reads one SSE `data:` JSON payload; null if it isn't JSON. */
export function readStreamDelta(payload: string): ChatStreamDelta | null {
    let parsed: any;
    try {
        parsed = JSON.parse(payload);
    } catch {
        return null;
    }
    const out: ChatStreamDelta = {};
    // OpenRouter reports a mid-stream failure as a chunk with an `error` field.
    if (parsed?.error) out.error = typeof parsed.error?.message === "string" ? parsed.error.message : JSON.stringify(parsed.error);
    const choice = parsed?.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (typeof delta?.content === "string" && delta.content) out.content = delta.content;
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) out.toolCalls = delta.tool_calls;
    if (typeof choice?.finish_reason === "string") out.finishReason = choice.finish_reason;
    return out;
}

/**
 * Assembles streamed tool calls. Each `delta.tool_calls[i]` is a fragment:
 * the first carries `index`, `id` and `function.name`, later ones append to
 * `function.arguments` (a JSON string split anywhere). Fragments without an
 * `index` (some providers) continue the last call unless they bring a new `id`.
 * Also accepts complete, non-streamed `message.tool_calls` the same way.
 */
export class ToolCallAssembler {
    private calls: ChatToolCall[] = [];
    /** Stream index -> position in `calls`. */
    private byIndex = new Map<number, number>();

    push(fragments: unknown[] | undefined): void {
        if (!Array.isArray(fragments)) return;
        for (const raw of fragments) {
            if (!raw || typeof raw !== "object") continue;
            const f = raw as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
            const id = typeof f.id === "string" ? f.id : "";
            let pos: number;
            if (typeof f.index === "number") {
                pos = this.byIndex.get(f.index) ?? -1;
                if (pos === -1) {
                    pos = this.calls.push({ id: "", name: "", arguments: "" }) - 1;
                    this.byIndex.set(f.index, pos);
                }
            } else {
                const last = this.calls[this.calls.length - 1];
                pos = !last || (id && last.id && last.id !== id) ? this.calls.push({ id: "", name: "", arguments: "" }) - 1 : this.calls.length - 1;
            }
            const call = this.calls[pos];
            if (id && !call.id) call.id = id;
            const name = f.function?.name;
            if (typeof name === "string" && name && name !== call.name) call.name = call.name ? call.name + name : name;
            const args = f.function?.arguments;
            if (typeof args === "string") call.arguments += args;
            else if (args && typeof args === "object") call.arguments += JSON.stringify(args);
        }
    }

    get size(): number {
        return this.calls.filter((c) => c.name).length;
    }

    /** The finished calls: unnamed fragments dropped, missing ids filled in, empty arguments as "{}". */
    result(): ChatToolCall[] {
        return this.calls
            .filter((c) => c.name)
            .map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, arguments: c.arguments.trim() || "{}" }));
    }
}

/** Parses a tool call's JSON arguments; anything that isn't a JSON object becomes {}. */
export function parseToolArguments(text: string): Record<string, unknown> {
    try {
        const value = JSON.parse(text || "{}");
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

/** The assistant message that carries tool calls, to put back into the conversation. */
export function assistantToolCallMessage(text: string, calls: ChatToolCall[]) {
    return {
        role: "assistant" as const,
        content: text || null,
        tool_calls: calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })),
    };
}

/**
 * Runs each tool call against `tools` and returns the `tool` messages with the results.
 * An unknown tool or a tool that throws gets an error result, so the model can carry on.
 */
export async function runChatToolCalls<Ctx>(calls: ChatToolCall[], tools: ChatTool<Ctx>[], ctx: Ctx) {
    return (await runChatToolCallsDetailed(calls, tools, ctx)).messages;
}

/** runChatToolCalls, and whether a tool ended the turn (every call still runs and gets its result). */
export async function runChatToolCallsDetailed<Ctx>(calls: ChatToolCall[], tools: ChatTool<Ctx>[], ctx: Ctx) {
    const out: { role: "tool"; tool_call_id: string; content: string }[] = [];
    let endTurn = false;
    for (const call of calls) {
        const tool = tools.find((t) => t.definition.function.name === call.name);
        let content: string;
        if (!tool) {
            content = `Error: there is no tool named "${call.name}".`;
        } else {
            try {
                const result = await tool.run(parseToolArguments(call.arguments), ctx);
                if (typeof result === "string") {
                    content = result;
                } else {
                    content = result.content;
                    if (result.endTurn) endTurn = true;
                }
            } catch (error) {
                content = `Error: ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        out.push({ role: "tool", tool_call_id: call.id, content });
    }
    return { messages: out, endTurn };
}
