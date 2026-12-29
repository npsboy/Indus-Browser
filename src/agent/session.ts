/**
 * Agent sessions: each sidebar conversation is one session with one agent and one
 * transcript (agent.ts / transcript.ts). Follow-up messages are appended to that transcript,
 * so the model sees the earlier turns natively (PLAN.md 3.5); the conversation is no longer
 * rebuilt into each run's instruction.
 */

/** A chat turn of the conversation the agent wasn't part of (agent.ts ChatTurn). */
export type AgentChatTurn = { role: "user" | "assistant"; content: string };

export type AgentRunRequest = {
    /** The sidebar conversation this run belongs to. Each one has its own agent. */
    sessionId: string;
    /** The user's message (the task). */
    text: string;
    /**
     * Chat turns of this conversation since the agent last ran in it (e.g. a chat handed to the
     * agent, or Auto mode switching from chat to the agent), so the agent sees what was said.
     */
    chatContext?: AgentChatTurn[];
};

const MAX_CHAT_TURNS = 20;
const MAX_TURN_CHARS = 4000;

/** Validates chat context from the renderer (untrusted IPC input): keeps well-formed turns, capped. */
export function sanitizeChatContext(value: unknown): AgentChatTurn[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((t): t is AgentChatTurn => !!t && typeof t === "object"
            && (t.role === "user" || t.role === "assistant") && typeof t.content === "string" && t.content.trim() !== "")
        .slice(-MAX_CHAT_TURNS)
        .map(t => ({ role: t.role, content: t.content.slice(0, MAX_TURN_CHARS) }));
}
