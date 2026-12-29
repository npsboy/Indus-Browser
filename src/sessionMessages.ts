// The sidebar conversation as the user sees it (displayed messages), and the rules that read it:
// which side (chat or agent) answered last, the chat turns the agent hasn't seen, and the
// conversation as the chat model is sent it. Pure code (no Electron), used by main.ts.

/** Which assistant handles a conversation's messages. Auto lets the chat model hand tasks to the agent. */
export type SessionMode = "agent" | "chat" | "auto";

/**
 * One displayed message. `mode` marks where the conversation switched between chat and the
 * agent (its text is the side it switched to); `view` marks how the agent sees the page from
 * there on ("dom", "visual" or a one-off "screenshot"); `agent` is one code-written agent line
 * (an action and its result, or a status notice); `narration` is the model's own sentence (PLAN.md 2.11).
 */
export type DisplayMessage = { role: "user" | "agent" | "narration" | "reply" | "warning" | "mode" | "view"; text: string };

export type ChatTurn = { role: "user" | "assistant"; content: string };

const DISPLAY_ROLES = new Set<DisplayMessage["role"]>(["user", "agent", "narration", "reply", "warning", "mode", "view"]);

export function isDisplayMessage(value: unknown): value is DisplayMessage {
    const m = value as DisplayMessage | null;
    return !!m && typeof m === "object" && DISPLAY_ROLES.has(m.role) && typeof m.text === "string";
}

export function isSessionMode(value: unknown): value is SessionMode {
    return value === "agent" || value === "chat" || value === "auto";
}

/** Whether the conversation's last answer came from the agent or from chat; null if nothing has answered yet. */
export function lastRoute(messages: readonly DisplayMessage[]): "agent" | "chat" | null {
    let sawReply = false;
    for (let i = messages.length - 1; i >= 0; i--) {
        const { role, text } = messages[i];
        if (role === "mode") return text === "agent" ? "agent" : "chat";
        if (role === "agent" || role === "narration") return "agent";
        if (role === "reply") sawReply = true;
        // A reply with no agent steps between it and its user message was a chat reply.
        else if (role === "user" && sawReply) return "chat";
    }
    return sawReply ? "chat" : null;
}

/** A switch marker if a message going to `route` changes sides from the conversation so far. */
export function routeSwitchNotice(route: "agent" | "chat", messages: readonly DisplayMessage[], mode: SessionMode): DisplayMessage[] {
    // A new conversation starts on its mode's side (Auto starts as chat).
    const previous = lastRoute(messages) ?? (mode === "agent" ? "agent" : "chat");
    return previous === route ? [] : [{ role: "mode", text: route }];
}

/**
 * The chat turns at the end of `messages` that the agent wasn't part of: those after the
 * conversation last switched to chat (or since it started, in a conversation that began as
 * chat). Empty when the agent was the last to act.
 */
export function chatTurnsSinceAgent(messages: readonly DisplayMessage[]): ChatTurn[] {
    if (lastRoute(messages) !== "chat") return [];
    const turns: ChatTurn[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === "mode" || m.role === "agent" || m.role === "narration" || m.role === "warning") break;
        if (m.role === "user") turns.unshift({ role: "user", content: m.text });
        else if (m.role === "reply") turns.unshift({ role: "assistant", content: m.text });
    }
    return turns;
}

/** `turns` without a last user turn that only repeats `task` (the task is sent to the agent anyway). */
export function withoutRepeatedTask(turns: readonly ChatTurn[], task: string): ChatTurn[] {
    const out = [...turns];
    const last = out[out.length - 1];
    if (last?.role === "user" && last.content.trim() === task.trim()) out.pop();
    return out;
}

function clip(text: string, max: number): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The conversation as the chat model should see it, ending with the newest user message.
 * Built from everything in the session, so what the agent did (its steps, answer or warning)
 * is known after switching back to chat.
 */
export function chatHistoryFor(messages: readonly DisplayMessage[]): ChatTurn[] {
    const out: ChatTurn[] = [];
    const push = (role: ChatTurn["role"], content: string) => {
        const last = out[out.length - 1];
        if (last && last.role === role) last.content += `\n${content}`;
        else out.push({ role, content });
    };
    let steps: string[] = [];
    let agentRan = false;
    const flushSteps = () => {
        if (steps.length === 0) return;
        const shown = steps.slice(-8).map(s => clip(s, 160));
        const label = steps.length > shown.length ? `last ${shown.length} of ${steps.length} steps` : "steps";
        push("assistant", `[Browser agent actions taken (${label}): ${shown.join(" → ")}]`);
        steps = [];
    };
    for (const m of messages) {
        if (m.role === "agent" || m.role === "narration") { steps.push(m.text); agentRan = true; continue; }
        if (m.role === "user") { flushSteps(); agentRan = false; push("user", m.text); continue; }
        if (m.role === "reply") {
            flushSteps();
            push("assistant", agentRan ? `[Browser agent finished and answered]: ${m.text}` : m.text);
            agentRan = false;
            continue;
        }
        if (m.role === "warning" && agentRan) { flushSteps(); push("assistant", `[Browser agent stopped with a warning]: ${clip(m.text, 600)}`); }
    }
    flushSteps();
    return out;
}

/** `messages` plus a `view` line, unless the last message already says the same. */
export function withViewMode(messages: readonly DisplayMessage[], mode: string): DisplayMessage[] {
    const last = messages[messages.length - 1];
    return last?.role === "view" && last.text === mode ? [...messages] : [...messages, { role: "view", text: mode }];
}

/** `messages` ending with a "switched to chat" marker (added unless it's already the last message). */
export function withChatMarker(messages: readonly DisplayMessage[]): DisplayMessage[] {
    const last = messages[messages.length - 1];
    return last?.role === "mode" && last.text === "chat" ? [...messages] : [...messages, { role: "mode", text: "chat" }];
}
