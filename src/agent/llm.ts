/**
 * Talks to OpenRouter through the backend Worker. The Worker only picks the model for a
 * role and adds the API key; everything else in a request (messages, tools, response
 * format, streaming) is built here, and OpenRouter's response comes back unchanged.
 */

const BACKEND_ORIGIN = "https://indus-backend.tushar-vijayanagar.workers.dev";
const BACKEND_URL = `${BACKEND_ORIGIN}/llm`;

/** Roles the backend has a model for `agent_strong` and `verifier` need the current Worker (see workerCapabilities). */
export type AgentRole = "planner" | "supervisor" | "agent" | "agent_strong" | "verifier" | "conversant" | "titler" | "decider";

export type LlmMessage = {
    role: "system" | "user" | "assistant" | "tool";
    content: unknown;
    /** Adds a prompt-cache breakpoint: everything up to and including this message is cached. */
    cache?: boolean;
    /** user: an image (data URL) sent with the message. */
    image?: string;
    /** assistant: the tool calls of the reply, with their ids. */
    toolCalls?: ToolCall[];
    /** assistant: the provider's reasoning, passed back unchanged (PLAN.md 2.1). */
    reasoningDetails?: unknown[];
    /** tool: the id of the call this is the result of. */
    toolCallId?: string;
};

/** One tool call of a reply. `id` is the provider's call id (generated when a provider leaves it out), for matching results to calls. */
export type ToolCall = { id: string; name: string; arguments: string };

/** Token usage of one finished LLM call, as OpenRouter reports it (`usage` may be null). */
export type LlmUsageEvent = { role: AgentRole; ok: boolean; status: number; usage: any };

const usageListeners = new Set<(event: LlmUsageEvent) => void>();

/**
 * Registers a listener told about every non-streaming postLlm response (role + OpenRouter
 * `usage`, which includes `cost`). Used by the benchmark (src/evalMode.ts). Returns an unsubscribe.
 * With no listeners registered, postLlm behaves exactly as before.
 */
export function onLlmUsage(listener: (event: LlmUsageEvent) => void): () => void {
    usageListeners.add(listener);
    return () => usageListeners.delete(listener);
}

function reportUsage(agentRole: AgentRole, response: Response) {
    if (usageListeners.size === 0) return;
    const notify = (usage: any) => {
        for (const listener of usageListeners) {
            try { listener({ role: agentRole, ok: response.ok, status: response.status, usage }); } catch { /* listener's problem */ }
        }
    };
    // Streams are not read here (the caller consumes them); report the call without usage.
    if (!(response.headers.get("content-type") || "").includes("application/json")) {
        notify(null);
        return;
    }
    // A clone, so the caller's body is untouched.
    response.clone().json().then((data) => notify(data?.usage ?? null), () => notify(null));
}

// ---- Worker version --------------------------------------------------------------------
// The current Worker answers /capabilities, translates the neutral cache hint per role and
// knows the new roles. An older deployment 404s there; then the client maps new roles to old
// ones and sends Anthropic-style cache markers itself, so the app works with either.

type WorkerCapabilities = { cacheHints: boolean; roles: string[] | null };
let capabilities: Promise<WorkerCapabilities> | null = null;
/** Old Worker: closest old role for each new one. */
const LEGACY_ROLE: Partial<Record<AgentRole, AgentRole>> = { agent_strong: "supervisor", verifier: "supervisor" };

export function workerCapabilities(fetchImpl: typeof fetch = fetch): Promise<WorkerCapabilities> {
    if (!capabilities) {
        capabilities = fetchImpl(`${BACKEND_ORIGIN}/capabilities`, { signal: AbortSignal.timeout(10_000) })
            .then(async (response) => {
                if (!response.ok) return { cacheHints: false, roles: null };
                const body = await response.json().catch(() => null);
                return { cacheHints: body?.cacheHints === true, roles: Array.isArray(body?.roles) ? body.roles : null };
            })
            .catch(() => {
                capabilities = null; // Network trouble: ask again next time rather than assume an old Worker.
                return { cacheHints: false, roles: null };
            });
    }
    return capabilities;
}

/** For tests. */
export function resetWorkerCapabilities(): void { capabilities = null; }

/** Rewrites the neutral `cache_breakpoint` hint to `cache_control` for an old Worker. */
function legacyCacheMarkers(payload: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(payload.messages)) return payload;
    return {
        ...payload,
        messages: payload.messages.map((m: any) => !Array.isArray(m?.content) ? m : {
            ...m,
            content: m.content.map((part: any) => {
                if (!part || typeof part !== "object" || !("cache_breakpoint" in part)) return part;
                const { cache_breakpoint, ...rest } = part;
                return cache_breakpoint ? { ...rest, cache_control: { type: "ephemeral" } } : rest;
            }),
        }),
    };
}

// ---- Requests with retries (PLAN.md 2.7) ---------------------------------------------------

/** Tries per request, including the first. */
export const LLM_MAX_TRIES = 4;
/** No response headers within this time = a timeout (the Worker itself gives up upstream at 45s). */
export const LLM_ATTEMPT_TIMEOUT_MS = 75_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 8_000;
const RETRY_AFTER_MAX_MS = 30_000;

export type RetryOptions = {
    fetchImpl?: typeof fetch;
    maxTries?: number;
    attemptTimeoutMs?: number;
    /** Called before waiting to retry (for logs / UI). */
    onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
    /** For tests: replaces the backoff sleep. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function isRetryableStatus(status: number): boolean {
    return status === 429 || status >= 500;
}

/** Retry-After as seconds or an HTTP date, in ms; undefined if absent or unreadable. */
export function parseRetryAfter(value: string | null): number | undefined {
    if (!value) return undefined;
    const seconds = Number(value.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

/** Exponential backoff with jitter; a server's Retry-After wins when longer (capped). */
export function backoffDelay(attempt: number, retryAfterMs?: number, random: () => number = Math.random): number {
    const exp = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS);
    const jittered = Math.round(exp * (0.5 + random() * 0.5));
    return retryAfterMs !== undefined ? Math.min(Math.max(retryAfterMs, jittered), RETRY_AFTER_MAX_MS) : jittered;
}

function abortError(signal?: AbortSignal): unknown {
    return signal?.reason ?? new DOMException("This operation was aborted", "AbortError");
}

/** Sleep that ends early (rejecting) when `signal` aborts, so Stop/Pause stay immediate. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError(signal));
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(timer); reject(abortError(signal)); };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * One fetch whose wait for response headers is limited to `timeoutMs`. The limit is lifted once
 * headers arrive, so a streamed body can take as long as it needs. The caller's signal still
 * aborts everything (body included).
 */
async function fetchWithHeaderTimeout(fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
        return await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
        if (timedOut && !signal?.aborted) {
            const timeout = new Error(`LLM request got no response within ${timeoutMs}ms`);
            timeout.name = "TimeoutError";
            throw timeout;
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Sends `payload` (an OpenRouter request body, without `model`) for `agentRole`. Network errors,
 * timeouts, 429 and 5xx are retried with exponential backoff and jitter (honouring Retry-After),
 * up to LLM_MAX_TRIES; other statuses are returned as is. Aborting `signal` (Stop/Pause) ends
 * it at once, also mid-backoff, with the abort error.
 */
export async function postLlm(agentRole: AgentRole, payload: Record<string, unknown>, signal?: AbortSignal, options: RetryOptions = {}): Promise<Response> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const maxTries = options.maxTries ?? LLM_MAX_TRIES;
    const sleep = options.sleep ?? sleepAbortable;
    const caps = await workerCapabilities(fetchImpl);
    const role = !caps.roles && LEGACY_ROLE[agentRole] ? LEGACY_ROLE[agentRole]! : agentRole;
    const body = JSON.stringify({ agentRole: role, payload: caps.cacheHints ? payload : legacyCacheMarkers(payload) });

    for (let attempt = 1; ; attempt++) {
        let reason: string;
        let retryAfterMs: number | undefined;
        try {
            const response = await fetchWithHeaderTimeout(fetchImpl, BACKEND_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
            }, options.attemptTimeoutMs ?? LLM_ATTEMPT_TIMEOUT_MS, signal);
            if (!isRetryableStatus(response.status) || attempt >= maxTries) {
                reportUsage(agentRole, response);
                return response;
            }
            reason = `HTTP ${response.status}`;
            retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
            await response.body?.cancel().catch(() => {});
        } catch (error) {
            if (signal?.aborted) throw error; // Stop / Pause: never retried.
            if (attempt >= maxTries) throw error;
            reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        }
        const delayMs = backoffDelay(attempt, retryAfterMs);
        console.warn(`[LLM] ${agentRole} request failed (${reason}); retry ${attempt}/${maxTries - 1} in ${delayMs}ms`);
        options.onRetry?.({ attempt, delayMs, reason });
        await sleep(delayMs, signal);
    }
}

/** One message as OpenRouter's chat completions API takes it. */
export type ApiMessage =
    | { role: "system" | "user"; content: Record<string, unknown>[] }
    | { role: "assistant"; content: string | null; tool_calls?: ApiToolCall[]; reasoning_details?: unknown[] }
    | { role: "tool"; tool_call_id: string; content: string };
type ApiToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

const textOf = (content: unknown): string => typeof content === "string" ? content : content === undefined || content === null ? "" : JSON.stringify(content);

/**
 * Converts messages to OpenRouter messages. Each message stays its own message: nothing is
 * ever merged into the system message, so a static system prompt stays byte-identical and the
 * provider's prompt cache keeps reusing it (OpenAI renders the tool definitions after all
 * system content, so any per-step system text would break the cached instructions + tools prefix).
 * - system / user: text content parts. `cache: true` adds the neutral `cache_breakpoint` hint
 *   ("everything up to here is a stable prefix"); the Worker turns it into a cache marker only
 *   for models that need one (PLAN.md 2.9). A user message's `image` is sent as an extra part.
 * - assistant: its text plus native `tool_calls` (with ids) and the provider's `reasoning_details`,
 *   passed back as they came (PLAN.md 2.1).
 * - tool: the result of one tool call, matched by `tool_call_id`.
 * `imageUrl`, if given, is sent as a final user message.
 */
export function buildMessages(messages: LlmMessage[], imageUrl?: string): ApiMessage[] {
    const out: ApiMessage[] = [];
    for (const m of messages) {
        if (m.role === "assistant" && (m.toolCalls?.length || m.reasoningDetails?.length)) {
            const text = textOf(m.content);
            out.push({
                role: "assistant",
                content: text || null,
                ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map(c => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments || "{}" } })) } : {}),
                ...(m.reasoningDetails?.length ? { reasoning_details: m.reasoningDetails } : {}),
            });
            continue;
        }
        if (m.role === "tool") {
            out.push({ role: "tool", tool_call_id: m.toolCallId ?? "", content: textOf(m.content) });
            continue;
        }
        if (m.role === "assistant") {
            out.push({ role: "assistant", content: textOf(m.content) });
            continue;
        }
        const part: Record<string, unknown> = { type: "text", text: textOf(m.content) };
        const content: Record<string, unknown>[] = [part];
        if (m.image) content.push({ type: "image_url", image_url: { url: m.image } });
        // The hint goes on the message's last part, so the whole message is inside the cached prefix.
        if (m.cache) content[content.length - 1].cache_breakpoint = true;
        out.push({ role: m.role, content });
    }
    if (imageUrl) {
        out.push({ role: "user", content: [{ type: "image_url", image_url: { url: imageUrl } }] });
    }
    return out;
}

/**
 * The assistant message of a chat completion response: its text, ALL its tool calls in order
 * (PLAN.md 2.5: several calls per turn) and the provider's `reasoning_details`, to be passed
 * back with the message on the next request (PLAN.md 2.1). `tool` is the first call, for
 * callers that only want one. Entries without a function name are dropped; missing ids get `call_<n>`.
 */
export function readCompletion(data: any): { reply: string; toolCalls: ToolCall[]; tool: ToolCall | null; reasoningDetails?: unknown[] } {
    const message = data?.choices?.[0]?.message;
    const raw: unknown[] = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const toolCalls: ToolCall[] = [];
    raw.forEach((entry: any, index) => {
        const fn = entry?.function;
        if (!fn || typeof fn.name !== "string" || fn.name === "") return;
        const args = fn.arguments;
        toolCalls.push({
            id: typeof entry.id === "string" && entry.id ? entry.id : `call_${index}`,
            name: fn.name,
            arguments: typeof args === "string" ? args : args === undefined || args === null ? "" : JSON.stringify(args),
        });
    });
    const reasoning = Array.isArray(message?.reasoning_details) && message.reasoning_details.length > 0 ? message.reasoning_details as unknown[] : undefined;
    return {
        reply: typeof message?.content === "string" ? message.content : "",
        toolCalls,
        tool: toolCalls[0] ?? null,
        ...(reasoning ? { reasoningDetails: reasoning } : {}),
    };
}

/** Request body for a reply in JSON mode (planner, supervisor and the checks). */
export function jsonModePayload(messages: LlmMessage[], imageUrl?: string) {
    return { messages: buildMessages(messages, imageUrl), response_format: { type: "json_object" } };
}

/** Parses a JSON-mode reply, falling back to the outermost {...}. Throws if none parses. */
export function parseJsonReply(reply: string): any {
    try {
        return JSON.parse(reply);
    } catch (error) {
        const start = reply.indexOf("{");
        const end = reply.lastIndexOf("}");
        if (start === -1 || end <= start) throw error;
        return JSON.parse(reply.slice(start, end + 1));
    }
}

/** Asks the decision model (Jev): state + typed questions in, typed answers out. */
export async function askDecider(state: Record<string, unknown>, questions: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const response = await postLlm("decider", { state, questions }, signal);
    if (!response.ok) {
        throw new LlmEndpointError(response.status, await response.text());
    }
    const answers = (await response.json())?.answers;
    if (!answers || typeof answers !== "object") {
        throw new LlmEndpointError(0, "Decider returned no answers");
    }
    return answers;
}

export class LlmEndpointError extends Error {
    readonly status: number;
    readonly body: string;

    constructor(status: number, body: string) {
        super(`LLM endpoint returned ${status}: ${body}`);
        this.name = "LlmEndpointError";
        this.status = status;
        this.body = body;
    }
}
