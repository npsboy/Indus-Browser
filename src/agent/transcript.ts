/**
 * The agent's conversation with its model (PLAN.md 2.1): ONE append-only transcript per
 * sidebar conversation, in the native chat format, kept across runs (follow-up messages,
 * Resume). Pure data and functions, no Electron, so it can be unit-tested and persisted:
 * an AgentTranscript is a plain JSON-serialisable object (a later SessionStore writes it
 * to disk as is).
 *
 * Message order: the static system prompt (not stored here, see toLlmMessages) → user task →
 * user observation (the page this step) → assistant reply with tool calls (ids) → one tool
 * message per call with the executor's result → user observation → …
 *
 * Affordability rules:
 * 1. Only the newest observation (page snapshot / screenshot, notes, checklist, scroll,
 *    tabs) is in full. When a new one is appended, the previous one is replaced, once, by a
 *    short placeholder; after that it never changes again, so the prompt cache only loses
 *    the most recent step.
 * 2. When the history passes a size limit, the old part is compressed into one summary
 *    message, once, and the conversation continues from it (compactionCut / applyCompaction).
 * 3. The notepad and the checklist live here too, and are shown only in the newest
 *    observation (formatted by the agent), so they survive summarising.
 */
import type { LlmMessage, ToolCall } from "./llm";

export type TranscriptToolCall = ToolCall;

export type TranscriptMessage =
    /** task: a request from the user; chat: conversation turns the agent wasn't part of; notice: a code-written note (loop nudge, resume); summary: rule 2. */
    | { role: "user"; kind: "task" | "chat" | "notice" | "summary"; content: string }
    /**
     * The page as the agent sees it at one step. While it is the newest, `content` (and
     * `image`) are in full and `placeholder` is what replaces them later; `omitted` is set then.
     */
    | { role: "user"; kind: "observation"; content: string; image?: string; placeholder?: string; omitted?: boolean }
    | { role: "assistant"; content: string; toolCalls: TranscriptToolCall[]; reasoningDetails?: unknown[] }
    | { role: "tool"; toolCallId: string; name: string; content: string };

export type ChecklistItem = { text: string; done: boolean };

export type AgentTranscript = {
    version: 1;
    messages: TranscriptMessage[];
    /** The agent's notepad (write_notes). */
    notes: string;
    /** The agent's checklist (plan tool). */
    checklist: ChecklistItem[];
    /** The tool call being carried out right now. Set while it runs, so an interrupted step can be told from one that never started. */
    runningCallId?: string;
    /** How many times the history was summarised (rule 2). */
    compactions?: number;
};

/** Result of a call that may or may not have happened (PLAN.md 2.7). */
export const INTERRUPTED_RESULT = "interrupted: this action may or may not have happened, check the page before repeating it";
/** Result of a call of an interrupted turn that never started. */
export const NOT_STARTED_RESULT = "not run: the step was interrupted before this call ran";

export function createTranscript(): AgentTranscript {
    return { version: 1, messages: [], notes: "", checklist: [] };
}

/** True for a value that looks like an AgentTranscript (e.g. one read back from disk). */
export function isTranscript(value: unknown): value is AgentTranscript {
    const t = value as AgentTranscript | null;
    return !!t && typeof t === "object" && t.version === 1 && Array.isArray(t.messages)
        && typeof t.notes === "string" && Array.isArray(t.checklist);
}

export function appendTask(t: AgentTranscript, content: string): void {
    t.messages.push({ role: "user", kind: "task", content });
}

export function appendUserNote(t: AgentTranscript, kind: "chat" | "notice", content: string): void {
    t.messages.push({ role: "user", kind, content });
}

/** Appends the newest observation and replaces every earlier one by its placeholder (rule 1). */
export function appendObservation(t: AgentTranscript, content: string, placeholder: string, image?: string): void {
    for (const m of t.messages) {
        if (m.role === "user" && m.kind === "observation" && !m.omitted) collapseObservation(m);
    }
    t.messages.push({ role: "user", kind: "observation", content, placeholder, ...(image ? { image } : {}) });
}

function collapseObservation(m: Extract<TranscriptMessage, { kind: "observation" }>): void {
    m.content = m.placeholder ?? "[older page observation omitted]";
    delete m.placeholder;
    delete m.image;
    m.omitted = true;
}

/**
 * Tool call ids as given, except ones already used in this transcript (or twice in this reply),
 * which get a suffix: a provider that leaves ids out gets `call_0` every turn from readCompletion.
 */
export function uniqueCallIds(t: AgentTranscript, calls: readonly TranscriptToolCall[]): TranscriptToolCall[] {
    const used = new Set<string>();
    for (const m of t.messages) {
        if (m.role === "assistant") m.toolCalls.forEach(c => used.add(c.id));
    }
    let turn = t.messages.filter(m => m.role === "assistant").length;
    return calls.map(c => {
        let id = c.id || "call";
        while (used.has(id)) id = `${c.id || "call"}_${++turn}`;
        used.add(id);
        return { ...c, id };
    });
}

export function appendAssistant(t: AgentTranscript, content: string, toolCalls: readonly TranscriptToolCall[], reasoningDetails?: unknown[]): void {
    t.messages.push({ role: "assistant", content, toolCalls: [...toolCalls], ...(reasoningDetails?.length ? { reasoningDetails } : {}) });
}

export function appendToolResult(t: AgentTranscript, toolCallId: string, name: string, content: string): void {
    t.messages.push({ role: "tool", toolCallId, name, content: content || "done" });
    if (t.runningCallId === toolCallId) delete t.runningCallId;
}

/** The tool calls of the last assistant message that have no result yet. */
export function openToolCalls(t: AgentTranscript): TranscriptToolCall[] {
    let i = t.messages.length - 1;
    const answered = new Set<string>();
    for (; i >= 0; i--) {
        const m = t.messages[i];
        if (m.role === "tool") answered.add(m.toolCallId);
        else if (m.role === "assistant") break;
        else return []; // A user message after the results: that turn is closed.
    }
    if (i < 0) return [];
    const last = t.messages[i] as Extract<TranscriptMessage, { role: "assistant" }>;
    return last.toolCalls.filter(c => !answered.has(c.id));
}

/**
 * Gives every open call of the last turn a result, so the transcript is valid again after an
 * error, Stop, Pause or a crash between an action and its recorded result: the call that was
 * running is "interrupted" (it may or may not have happened), later ones "not run". Returns
 * how many results were added.
 */
export function closeOpenTurn(t: AgentTranscript): number {
    const open = openToolCalls(t);
    for (const c of open) {
        appendToolResult(t, c.id, c.name, c.id === t.runningCallId ? INTERRUPTED_RESULT : NOT_STARTED_RESULT);
    }
    delete t.runningCallId;
    return open.length;
}

/** The user's requests (task messages), oldest first. */
export function tasksOf(messages: readonly TranscriptMessage[]): string[] {
    return messages.filter(m => m.role === "user" && m.kind === "task").map(m => m.content);
}

/** The newest observation's full text, if it isn't omitted yet. */
export function latestObservation(t: AgentTranscript): string | undefined {
    for (let i = t.messages.length - 1; i >= 0; i--) {
        const m = t.messages[i];
        if (m.role === "user" && m.kind === "observation") return m.omitted ? undefined : m.content;
    }
    return undefined;
}

/**
 * The request messages for the model: the static system prompt first (exactly one system
 * message, never anything per-step in it), then the transcript. One cache hint goes on the
 * system prompt and one on the last stable user message, the last one before the newest
 * observation: everything up to it is identical in the next request (models with explicit
 * caching, e.g. Anthropic, need the hint; others cache identical prefixes by themselves).
 */
export function toLlmMessages(t: AgentTranscript, systemPrompt: string): LlmMessage[] {
    let newestObservation = -1;
    for (let i = t.messages.length - 1; i >= 0; i--) {
        const m = t.messages[i];
        if (m.role === "user" && m.kind === "observation" && !m.omitted) { newestObservation = i; break; }
    }
    let stable = -1;
    const limit = newestObservation === -1 ? t.messages.length : newestObservation;
    for (let i = limit - 1; i >= 0; i--) {
        if (t.messages[i].role === "user") { stable = i; break; }
    }
    const out: LlmMessage[] = [{ role: "system", content: systemPrompt, cache: true }];
    t.messages.forEach((m, i) => {
        const cache = i === stable ? { cache: true } : {};
        if (m.role === "assistant") {
            out.push({ role: "assistant", content: m.content, toolCalls: m.toolCalls, ...(m.reasoningDetails ? { reasoningDetails: m.reasoningDetails } : {}) });
        } else if (m.role === "tool") {
            out.push({ role: "tool", content: m.content, toolCallId: m.toolCallId });
        } else if (m.kind === "observation") {
            out.push({ role: "user", content: m.content, ...(m.image && !m.omitted ? { image: m.image } : {}), ...cache });
        } else {
            out.push({ role: "user", content: m.content, ...cache });
        }
    });
    return out;
}

// ---- Rule 2: summarising a long history ------------------------------------------------

/** Size of the history in characters (reasoning blobs and images aside, which aren't text the model reads as such; the newest full observation aside, since it is replaced every step). */
export function historySize(t: AgentTranscript): number {
    let size = 0;
    for (const m of t.messages) {
        if (m.role === "user" && m.kind === "observation" && !m.omitted) continue;
        size += m.content.length;
        if (m.role === "assistant") for (const c of m.toolCalls) size += c.name.length + c.arguments.length;
    }
    return size;
}

/**
 * Where the kept part starts when the history is summarised, keeping the last `keepTurns`
 * model turns verbatim: at the user messages right before the oldest kept assistant message
 * (so no tool call is ever separated from its result). Null if there's too little before it.
 */
export function compactionCut(t: AgentTranscript, keepTurns: number): number | null {
    const assistants: number[] = [];
    t.messages.forEach((m, i) => { if (m.role === "assistant") assistants.push(i); });
    if (assistants.length <= keepTurns) return null;
    let cut = assistants[assistants.length - keepTurns];
    while (cut > 0 && t.messages[cut - 1].role === "user") cut--;
    // Summarising one or two messages gains nothing.
    return cut >= 3 ? cut : null;
}

/** Replaces messages before `cut` by one summary message (the user's requests in it verbatim). */
export function applyCompaction(t: AgentTranscript, cut: number, summary: string): void {
    const old = t.messages.slice(0, cut);
    const requests = tasksOf(old);
    const previous = old.filter(m => m.role === "user" && m.kind === "summary").length > 0;
    const content = [
        `[Summary of the earlier part of this conversation${previous ? " (it includes an earlier summary)" : ""}, written to keep the conversation short.]`,
        requests.length > 0 ? `The user's requests in that part, verbatim:\n${requests.map((r, i) => `${i + 1}. ${r}`).join("\n")}` : "",
        `What happened:\n${summary.trim()}`,
    ].filter(Boolean).join("\n\n");
    t.messages.splice(0, cut, { role: "user", kind: "summary", content });
    t.compactions = (t.compactions ?? 0) + 1;
}

const clip = (text: string, max: number) => {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** A plain-text rendering of messages for the summariser. */
export function renderForSummary(messages: readonly TranscriptMessage[], maxChars = 60_000): string {
    const lines: string[] = [];
    for (const m of messages) {
        if (m.role === "assistant") {
            const calls = m.toolCalls.map(c => `${c.name} ${clip(c.arguments, 400)}`).join(" | ");
            lines.push(`AGENT${m.content ? ` (said: ${clip(m.content, 300)})` : ""}: ${calls || "(no tool call)"}`);
        } else if (m.role === "tool") {
            lines.push(`  RESULT of ${m.name}: ${clip(m.content, 400)}`);
        } else if (m.kind === "observation") {
            lines.push(`PAGE: ${clip(m.content, m.omitted ? 200 : 1500)}`);
        } else {
            lines.push(`${m.kind.toUpperCase()}: ${clip(m.content, 2000)}`);
        }
    }
    const text = lines.join("\n");
    // Keep the end (the most recent part) if it's too long.
    return text.length > maxChars ? `…${text.slice(-maxChars)}` : text;
}

/** A summary written by code, when the summariser model isn't available: the agent's steps and their results, briefly. */
export function fallbackSummary(messages: readonly TranscriptMessage[]): string {
    const lines: string[] = [];
    const results = new Map<string, string>();
    for (const m of messages) if (m.role === "tool") results.set(m.toolCallId, m.content);
    for (const m of messages) {
        if (m.role === "assistant") {
            for (const c of m.toolCalls) lines.push(`- ${c.name} ${clip(c.arguments, 160)} → ${clip(results.get(c.id) ?? "", 160)}`);
        } else if (m.role === "user" && m.kind === "summary") {
            lines.push(clip(m.content, 3000));
        } else if (m.role === "user" && m.kind === "notice") {
            lines.push(`- (note) ${clip(m.content, 200)}`);
        }
    }
    const text = lines.join("\n");
    return text.length > 12_000 ? `(older steps left out)\n…${text.slice(-12_000)}` : text;
}

// ---- The newest observation's parts ------------------------------------------------------

/** "[x] 1. …" lines; empty string for an empty checklist. */
export function formatChecklist(items: readonly ChecklistItem[]): string {
    return items.map((item, i) => `[${item.done ? "x" : " "}] ${i + 1}. ${item.text}`).join("\n");
}

/** Turns without a checklist update after which the page view reminds the agent to keep it current. */
export const CHECKLIST_NUDGE_AFTER_TURNS = 3;

/**
 * A short reminder for the newest page view when the agent has a checklist with open items but has
 * not touched it for a few turns (it often forgets to tick items off). Empty when nothing is due.
 */
export function checklistNudge(items: readonly ChecklistItem[], turnsSinceUpdate: number): string {
    if (items.length === 0 || items.every(i => i.done) || turnsSinceUpdate < CHECKLIST_NUDGE_AFTER_TURNS) return "";
    return `\n(You haven't updated your checklist for ${turnsSinceUpdate} steps. If any item is done now, tick it off with plan in your next reply.)`;
}

/** Most items a checklist keeps, and the longest item text. */
export const CHECKLIST_MAX_ITEMS = 20;
export const CHECKLIST_MAX_TEXT = 200;

/** Cleans a checklist the model wrote: trims, drops empty items, caps count and length. */
export function normalizeChecklist(items: readonly ChecklistItem[]): ChecklistItem[] {
    return items
        .map(item => ({ text: item.text.replace(/\s+/g, " ").trim().slice(0, CHECKLIST_MAX_TEXT), done: item.done === true }))
        .filter(item => item.text !== "")
        .slice(0, CHECKLIST_MAX_ITEMS);
}
