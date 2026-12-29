import { processScreenshotForAgent } from "./screenshotProcessor";
import {
    drawElementLabels,
    extractInteractiveElements,
    extractVisibleText,
    formatDomSnapshot,
    formatElementList,
    type LabeledElement,
    type LabelMap,
} from "./elementLabeler";
import {
    GRID_MODE_REGISTRY, LABEL_MODE_REGISTRY,
    type ActionCommand, type CallOutcome, type MetaCommand, type WriteNotesCommand,
} from "./tools";
import {
    classifyCall, detectPageChange, isFailureResult, runBatch,
    type CallClass, type CallOutcome as BatchCallOutcome, type PageState,
} from "./batch";
import { buildMessages, postLlm, readCompletion, type AgentRole } from "./llm";
import { readFileSync, promises as fsPromises } from "fs";
import { untrusted } from "./untrusted";
import type { AgentApprovalBridge } from "./approvalTypes";
import { maskElementDescriptions, maskSensitiveText, prepareScreenshotForModel } from "./safety";
import { describeAction } from "./actionText";
import { createApprovalGate, type PageSafety } from "./approvalGate";
import { createExecutor } from "./executor";
import {
    AgentTabClosedError, getAgentSurface as readAgentSurface, getAgentSurfaceInfo as readAgentSurfaceInfo, runInMainFrame,
    type ActiveSurface, type AgentTabBridge, type AgentTabInfo,
} from "./surface";
import { armPageActivity, pageActivity, waitForSettle, SETTLE_CAP_MS, SETTLE_QUIET_MS } from "./pageActivity";
import { scrollPollState } from "./settle";
import {
    appendAssistant, appendObservation, appendTask, appendToolResult, appendUserNote, applyCompaction, closeOpenTurn,
    compactionCut, createTranscript, fallbackSummary, formatChecklist, checklistNudge, historySize, isTranscript, latestObservation,
    normalizeChecklist, renderForSummary, tasksOf, toLlmMessages, uniqueCallIds,
    type AgentTranscript, type ChecklistItem,
} from "./transcript";
import { buildVerifierPayload, MAX_VERIFIER_REJECTIONS, parseVerdict, shouldVerify, type Verdict } from "./verifier";
import {
    actionKey, createLoopDetector, fingerprint, screenshotThumb, shouldExtendBudget,
    BUDGET_EXTENSION_MS, BUDGET_EXTENSION_TURNS, PROGRESS_WINDOW, STOP_AT,
    type LoopDetector, type LoopVerdict, type PageFingerprint, type Thumb,
} from "./loopDetector";
import { join } from "path";
import { tmpdir } from "os";

// Action timing (PLAN.md 2.6): click / typing waits live in executor.ts, the settle rule after
// every action (SETTLE_QUIET_MS / SETTLE_CAP_MS) in pageActivity.ts. Tune against the benchmark.
/** Scroll position polling after a scroll: interval, cap, and how long "hasn't moved yet" may mean "not started". */
const SCROLL_POLL_MS = 50;
const SCROLL_POLL_CAP_MS = 1000;
const SCROLL_NO_MOVE_GRACE_MS = 200;

/**
 * How the model picks what to click:
 * - "labels": every interactive element is boxed and numbered on the screenshot; the model returns a label.
 * - "grid":   legacy mode — a lettered grid is drawn over the screenshot and the model returns grid coordinates.
 */
type TargetingMode = "labels" | "grid";
const TARGETING_MODE: TargetingMode = "labels";
/** The tools the model is given, and how its calls are read (PLAN.md 3.3). */
const TOOL_REGISTRY = TARGETING_MODE === "labels" ? LABEL_MODE_REGISTRY : GRID_MODE_REGISTRY;

/**
 * How the agent sees the page (label targeting only; grid mode always uses screenshots):
 * - "dom":    a text snapshot of the page (labelled elements + visible text), no screenshot. Default.
 * - "visual": a labelled screenshot every step, plus the element list.
 * The agent picks with the view tool: "text" = dom, "screenshot_always" = visual, and
 * "screenshot_once" = a screenshot with the next step only, in DOM mode.
 */
type ObservationMode = "dom" | "visual";
const DEFAULT_OBSERVATION_MODE: ObservationMode = "dom";

const basePrompt = readFileSync(join(__dirname, TARGETING_MODE === "labels" ? "prompts/agent-prompt.md" : "prompts/agent-prompt-grid.md"), "utf-8");

/** Task-specific tips. All of them go into the static (cached) system prompt (PLAN.md 2.3). */
interface TaskTip { id: string; description: string; text: string }
const taskTips: TaskTip[] = readFileSync(join(__dirname, "prompts/task-tips.md"), "utf-8")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/^## /m)
    .slice(1)
    .map(section => {
        const [header, ...body] = section.split("\n");
        const [id, description = ""] = header.split("|");
        return {
            id: id.trim(),
            description: description.trim(),
            text: body.join("\n").trim(),
        };
    });
const agentPrompt = taskTips.length === 0 ? basePrompt
    : `${basePrompt.trimEnd()}\n\n**Task tips** (use one only when it fits what you are doing):\n\n${taskTips.map(t => `### ${t.description || t.id}\n${t.text}`).join("\n\n")}\n`;
/** The optional end-of-run verifier's instructions (verifier.ts). */
const verifierPrompt = readFileSync(join(__dirname, "prompts/verifier-prompt.md"), "utf-8");
/** Instructions for summarising a long history (rule 2 in transcript.ts). */
const summaryPrompt = readFileSync(join(__dirname, "prompts/summary-prompt.md"), "utf-8");

/** History size (characters, see historySize) from which its old part is summarised (rule 2 in transcript.ts). */
const COMPACT_AT_CHARS = 60_000;
/** Model turns kept verbatim when the history is summarised. */
const COMPACT_KEEP_TURNS = 8;
/**
 * Role the summary is written by: a cheap model, and not `agent`, whose calls the benchmark
 * counts as the agent's turns (src/evalMode.ts).
 */
const SUMMARY_ROLE: AgentRole = "titler";

class AgentStoppedError extends Error {
    constructor(message = "Agent stopped by user") {
        super(message);
        this.name = "AgentStoppedError";
    }
}

class AgentPausedError extends Error {
    constructor(message = "Agent paused by user") {
        super(message);
        this.name = "AgentPausedError";
    }
}

export { AgentTabClosedError };
export type { AgentTabBridge, AgentTabInfo, AgentTabSurface } from "./surface";
export type { AgentTranscript, ChecklistItem } from "./transcript";

export type AgentRuntimeOptions = {
    /** Sends an agent event to the UI; main tags it with the agent's conversation. */
    emit: (channel: string, payload?: unknown) => void;
    tabs: AgentTabBridge;
    /** Approval gate + user takeover (PLAN.md 1.2). Without it, gated actions are denied (fail closed). */
    approvals?: AgentApprovalBridge;
    /** The conversation's transcript to start from (e.g. one a SessionStore read back); a new one otherwise. */
    transcript?: AgentTranscript;
    /** Called after every change to the transcript, with the live object (persist a JSON copy; debounce there). */
    onTranscriptChange?: (transcript: AgentTranscript) => void;
};

/** A conversation turn the agent wasn't part of (a chat reply in the same conversation). */
export type ChatTurn = { role: "user" | "assistant"; content: string };

export type AgentRunOptions = {
    /** Replaces the runtime's transcript before running (e.g. one restored from disk). */
    transcript?: AgentTranscript;
    /** Chat turns of this conversation since the agent's last run, added before the task so it sees them. */
    chatContext?: ChatTurn[];
};

/**
 * How a run ended. done: final answer; warned: the agent ended with a warning; stopped: by the
 * user; budget: step/time budget used up; stuck: kept repeating an action; failed: an error
 * (e.g. the model's endpoint after its retries).
 */
export type AgentRunStatus = "done" | "warned" | "stopped" | "budget" | "stuck" | "failed";

export type AgentRunResult = {
    /** The final answer ("" if there is none). */
    answer: string;
    status: AgentRunStatus;
    /** For "failed": what went wrong. */
    error?: string;
    /** The transcript is kept and resume() continues it (budget, stuck, failed). */
    resumable: boolean;
};

export type AgentRuntime = {
    /** Runs `instruction` as the next request of the conversation, appended to its transcript. */
    run(instruction: string, options?: AgentRunOptions): Promise<AgentRunResult>;
    /**
     * Continues the transcript after a run ended resumable (no new request). `reason` says why
     * the run stopped ("because ..."), for a runtime that didn't see it end (e.g. after a restart).
     */
    resume(options?: { transcript?: AgentTranscript; reason?: string }): Promise<AgentRunResult>;
    /** The live transcript (plain JSON data). Don't mutate it; copy it (JSON) to persist. */
    getTranscript(): AgentTranscript;
    setStopped(stopped: boolean): void;
    setPaused(paused: boolean): void;
    isStopped(): boolean;
};

/**
 * Creates one agent. Each sidebar conversation gets its own, so several can run at once,
 * each in its own tab, with its own transcript (which holds its notepad and checklist).
 */
/** The user's saved memory notes as a prompt section ("" when none or off); set by main.ts. */
let memoryProvider: () => string = () => "";
export function setAgentMemoryProvider(provider: () => string): void {
    memoryProvider = provider;
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
    const { emit, tabs, approvals } = options;
    let pendingFetchAbortController: AbortController | null = null;

    function throwIfStopped(): void {
        if (agentStopped) {
            throw new AgentStoppedError();
        }
        if (agentPaused) {
            throw new AgentPausedError();
        }
    }

    async function sleepInterruptible(ms: number, stepMs = 100): Promise<void> {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            throwIfStopped();
            await new Promise<void>(resolve => setTimeout(resolve, Math.min(stepMs, end - Date.now())));
        }
        throwIfStopped();
    }

    /** The conversation with the model (PLAN.md 2.1, transcript.ts); also holds the notepad and checklist. */
    let transcript: AgentTranscript = options.transcript && isTranscript(options.transcript) ? options.transcript : createTranscript();

    /** Tells the owner (e.g. a SessionStore) the transcript changed. */
    function changed(): void {
        try {
            options.onTranscriptChange?.(transcript);
        } catch (error) {
            console.warn("[Agent] onTranscriptChange failed:", error);
        }
    }

    /** The notepad is shown whole in every step's observation; this caps it. */
    const NOTES_MAX_LENGTH = 8000;

    function notesContext(): string {
        if (!transcript.notes) return "\n\nYour notepad: empty.";
        return `\n\n=== YOUR NOTEPAD (written by you earlier) ===\n${transcript.notes}\n=== END OF NOTEPAD ===`;
    }

    /** Page views shown since the agent last wrote its checklist (for the reminder). */
    let turnsSinceChecklistUpdate = 0;

    function checklistContext(): string {
        if (transcript.checklist.length === 0) return "";
        turnsSinceChecklistUpdate++;
        return `\n\nYour checklist (update it with plan):\n${formatChecklist(transcript.checklist)}${checklistNudge(transcript.checklist, turnsSinceChecklistUpdate)}`;
    }

    /** The agent's tab as of the last check; when it changes, the agent has more than one tab in play. */
    let lastOwnTabId: string | undefined;

    /**
     * Notes which tab the agent is in. Once it has moved to another tab (e.g. a click opened
     * a new one, which the UI makes the agent's tab), the list of open tabs is attached to
     * every later step so it can find its way back. Returns the new tab if it just moved.
     */
    function trackOwnTab(openTabs: AgentTabInfo[]): AgentTabInfo | undefined {
        const own = openTabs.find(t => t.isAgentTab);
        if (!own) return undefined;
        const moved = lastOwnTabId !== undefined && own.id !== lastOwnTabId;
        lastOwnTabId = own.id;
        if (!moved) return undefined;
        return own;
    }

    /**
     * The model sometimes writes final_answer as JSON despite being told not to.
     * Turn such an answer into readable Markdown; leave anything else untouched.
     */
    function humanizeFinalAnswer(answer: string): string {
        const trimmed = answer.trim();
        if (!/^[[{]/.test(trimmed)) return answer;
        let data: unknown;
        try {
            data = JSON.parse(trimmed);
        } catch {
            return answer;
        }
        if (data === null || typeof data !== "object") return answer;

        const label = (key: string) => {
            const words = key.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
            return words.charAt(0).toUpperCase() + words.slice(1);
        };
        const inline = (value: unknown): string => {
            if (value === null || value === undefined) return "—";
            if (typeof value === "boolean") return value ? "Yes" : "No";
            if (Array.isArray(value)) return value.map(inline).join(", ");
            if (typeof value === "object") {
                return Object.entries(value as Record<string, unknown>)
                    .map(([k, v]) => `${label(k)}: ${inline(v)}`)
                    .join(" · ");
            }
            return String(value);
        };
        const block = (value: unknown): string => {
            if (Array.isArray(value)) return value.map(item => `- ${inline(item)}`).join("\n");
            if (value && typeof value === "object") {
                return Object.entries(value as Record<string, unknown>)
                    .map(([k, v]) => (v && typeof v === "object")
                        ? `**${label(k)}:**\n${block(v)}`
                        : `**${label(k)}:** ${inline(v)}`)
                    .join("\n\n");
            }
            return inline(value);
        };
        return block(data);
    }

    /** Updates the notepad and mirrors it to the UI's live notepad panel. */
    function setAgentNotes(notes: string): void {
        transcript.notes = notes;
        emit("agent:notes", notes);
        changed();
    }

    /** Replaces the checklist and shows it in the sidebar. */
    function setChecklist(items: ChecklistItem[]): void {
        transcript.checklist = items;
        turnsSinceChecklistUpdate = 0;
        emit("agent:plan", items);
        changed();
    }

    /** Applies a write_notes command and returns its result for the model. */
    function applyNotesCommand(cmd: WriteNotesCommand): string {
        const agentNotes = transcript.notes;
        const text = cmd.text;
        let next: string;
        if (cmd.mode === "edit") {
            // Overwrite one exact passage. It must match exactly once, so the agent
            // never changes a part of its notes it didn't mean to.
            const find = cmd.find ?? "";
            if (!find) return `failed: mode "edit" needs \`find\` (the exact text in your notepad to overwrite).`;
            const count = agentNotes.split(find).length - 1;
            if (count === 0) return "failed: `find` text not found in your notepad. Copy it exactly from YOUR NOTEPAD.";
            if (count > 1) return `failed: \`find\` text appears ${count} times in your notepad. Include more of the surrounding text so it's unique.`;
            const at = agentNotes.indexOf(find);
            const before = agentNotes.slice(0, at);
            let after = agentNotes.slice(at + find.length);
            // Deleting a whole line shouldn't leave an empty one behind where it was.
            if (!text && after.startsWith("\n") && (before === "" || before.endsWith("\n"))) after = after.slice(1);
            next = before + text + after;
            if (!text && !after && next.endsWith("\n")) next = next.slice(0, -1);
        } else if (cmd.mode === "replace") {
            next = text;
        } else {
            next = agentNotes ? `${agentNotes}\n${text}` : text;
        }
        if (next.length > NOTES_MAX_LENGTH) {
            return `failed: notepad would exceed ${NOTES_MAX_LENGTH} chars. Use mode "replace" with a shorter summary.`;
        }
        setAgentNotes(next);
        return cmd.mode === "edit"
            ? `edited; notepad is now ${transcript.notes.length} chars`
            : `saved; notepad is now ${transcript.notes.length} chars`;
    }

    type ScrollPosition = { y: number; viewport: number; height: number; inner: boolean };

    /**
     * Where the page is scrolled to, so the agent knows what it has already seen.
     * Uses the document, or for app-style pages that keep the document fixed, the
     * largest scrollable container.
     */
    async function getScrollPosition(wc: Electron.WebContents): Promise<ScrollPosition | undefined> {
        return runInMainFrame<ScrollPosition>(wc, `
            (() => {
                const root = document.scrollingElement || document.documentElement;
                const pos = { y: root.scrollTop, viewport: window.innerHeight, height: root.scrollHeight, inner: false };
                if (pos.height > pos.viewport + 2) return pos;
                let best = null, bestArea = 0;
                for (const el of document.querySelectorAll('body *')) {
                    if (el.scrollHeight <= el.clientHeight + 2 || el.clientHeight < 100) continue;
                    const overflow = getComputedStyle(el).overflowY;
                    if (overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') continue;
                    const area = el.clientWidth * el.clientHeight;
                    if (area > bestArea) { best = el; bestArea = area; }
                }
                if (best && bestArea > window.innerWidth * window.innerHeight * 0.3) {
                    return { y: best.scrollTop, viewport: best.clientHeight, height: best.scrollHeight, inner: true };
                }
                return pos;
            })()
        `, 2000);
    }

    function describeScrollPosition(p: ScrollPosition): string {
        const top = Math.round(p.y);
        const bottom = Math.round(p.y + p.viewport);
        const total = Math.round(p.height);
        const area = p.inner ? "main scroll area" : "page";
        if (total <= p.viewport + 2) return `the whole ${area} fits on screen (nothing to scroll)`;
        const where = top <= 2 ? "at the top"
            : bottom >= total - 2 ? "at the bottom"
            : `${Math.round((bottom / total) * 100)}% of the way down`;
        return `${area} showing ${top}–${bottom}px of ${total}px (${where})`;
    }

    /** Past-action result for a scroll or scrolling keypress: where it ended up, or that nothing moved. */
    function describeScrollChange(before: ScrollPosition, after: ScrollPosition, targetedElement: boolean): string {
        if (Math.abs(after.y - before.y) < 2) {
            return targetedElement
                ? `${after.inner ? "main scroll area" : "page"} did not move (the targeted element may have scrolled instead); still ${describeScrollPosition(after)}`
                : `did not move; still ${describeScrollPosition(after)}`;
        }
        return `now ${describeScrollPosition(after)}`;
    }

    /** Page text fetched by read_page, sent with the next agent call only (cleared after it). */
    let pageTextNextCall = "";
    /** Words read_page returns when the agent doesn't ask for a specific amount. */
    const READ_PAGE_DEFAULT_WORDS = 5000;

    /** read_page tool: extracts the current page's text into the next agent call. Returns the result shown to the model. */
    async function applyReadPage(maxWords: number | undefined, wholePage: boolean): Promise<string> {
        if (maxWords !== undefined && maxWords < 1) {
            return "failed: `max_words` must be a positive whole number (or left out for the default).";
        }
        const limit = maxWords !== undefined ? Math.floor(maxWords) : READ_PAGE_DEFAULT_WORDS;
        const surface = await getAgentSurface();
        if (surface?.kind !== "webview") return "failed: no web page is open to read.";
        // Unless the whole page is asked for, read just the main content (a lone <article>, or
        // <main>) so menus, sidebars, ads and the footer don't bury it. Several <article>s mean a
        // feed or result list, where one of them isn't the content. A candidate that holds only a
        // small part of the page's text (e.g. one card) is skipped in favour of the whole page.
        const page = await runInMainFrame<{ title: string; text: string; mainOnly: boolean }>(surface.wc, `
            (() => {
                const title = document.title || "";
                if (!document.body) return { title, text: "", mainOnly: false };
                const full = document.body.innerText || "";
                if (!${wholePage}) {
                    const articles = document.querySelectorAll('article');
                    const candidates = [...document.querySelectorAll('main, [role="main"]')];
                    if (articles.length === 1) candidates.unshift(articles[0]);
                    for (const el of candidates) {
                        const text = el.innerText || "";
                        if (text.trim().length >= 500 && text.length >= full.length * 0.2) return { title, text, mainOnly: true };
                    }
                }
                return { title, text: full, mainOnly: false };
            })()
        `, 5000);
        if (!page) return "failed: couldn't read the page's text (it may still be loading). Try again in a moment.";
        const text = page.text
            .replace(/[ \t ]+/g, " ")
            .replace(/ *\n */g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
        if (!text) return "the page has no readable text (it may be an image, canvas or video).";

        // Cut after the limit-th word, keeping the text's line breaks.
        const wordPattern = /\S+/g;
        let totalWords = 0;
        let cutAt = text.length;
        for (let m = wordPattern.exec(text); m; m = wordPattern.exec(text)) {
            totalWords++;
            if (totalWords === limit) cutAt = m.index + m[0].length;
        }
        const truncated = totalWords > limit;
        const shownWords = truncated ? limit : totalWords;
        const url = surface.wc.getURL();
        const scope = page.mainOnly ? "main content only — menus, sidebars and footer left out; call read_page with whole_page: true if you need them" : "whole page";
        const header = `\n\n=== PAGE TEXT (from read_page: ${page.title ? `"${page.title}" — ` : ""}${url}; ${scope}) ===\n`;
        const footer = truncated
            ? `\n=== END OF PAGE TEXT — cut short: showing only the first ${shownWords} of ${totalWords} words. For all of it, call read_page with max_words: ${totalWords}${wholePage ? " and whole_page: true" : ""}. ===`
            : "\n=== END OF PAGE TEXT ===";
        pageTextNextCall = `${header}${untrusted(maskSensitiveText(text.slice(0, cutAt)), url)}${footer}`;
        const what = page.mainOnly ? "main content" : "page";
        return truncated
            ? `got the first ${shownWords} of ${totalWords} words of the ${what} (cut short); the text is shown in the next step only — note what you need`
            : `got the whole ${what} (${totalWords} words); the text is shown in the next step only — note what you need`;
    }

    /** One line telling the agent which observation mode it's in and how to change it. Label mode only. */
    function modeContext(hasImage: boolean): string {
        if (TARGETING_MODE !== "labels") return "";
        if (observationMode === "visual") return `\nView: screenshot_always (labelled screenshot every step). Call view "text" to go back to the faster text snapshot once you don't need to see the page.`;
        return hasImage
            ? `\nView: text. This step includes a screenshot (this time only).`
            : `\nView: text (text snapshot, no screenshot). Call view "screenshot_once" to see the page once, or view "screenshot_always" for a screenshot every step.`;
    }

    /**
     * Sends one request for `role` with Stop / Pause wired to its abort (they end it at once),
     * and returns the response body. Throws on an HTTP error (postLlm already retried
     * network errors, timeouts, 429 and 5xx).
     */
    async function postJson(role: AgentRole, payload: Record<string, unknown>): Promise<any> {
        throwIfStopped();
        pendingFetchAbortController = new AbortController();
        let response: Response;
        try {
            response = await postLlm(role, payload, pendingFetchAbortController.signal);
        } catch (error) {
            if (error instanceof Error && error.name === "AbortError") {
                if (agentStopped) throw new AgentStoppedError();
                if (agentPaused) throw new AgentPausedError();
            }
            throw error;
        } finally {
            pendingFetchAbortController = null;
        }
        throwIfStopped();
        if (!response.ok) {
            const errText = await response.text();
            console.error(`[Agent] ${role} endpoint error ${response.status}:`, errText);
            throw new Error(`The ${role} model's endpoint returned ${response.status}: ${errText.slice(0, 300)}`);
        }
        return response.json();
    }

    /**
     * One model turn: the whole transcript after the static system prompt (PLAN.md 2.1). `role` is
     * `agent`, or `agent_strong` while loop detection has escalated (PLAN.md 2.8), on the same transcript.
     */
    async function callModel(role: AgentRole) {
        const data = await postJson(role, {
            messages: buildMessages(toLlmMessages(transcript, agentPrompt + memoryProvider())),
            tools: TOOL_REGISTRY.specs,
            // Every agent step must be a tool call. (JSON mode isn't used here: it made the model
            // write even the user-facing final_answer text as JSON.) Anthropic models via OpenRouter
            // reject a forced tool_choice ("required" or a named tool) with a 400, so the strong role
            // gets "auto"; a reply without a tool call is then fed back as a mistake, like any other.
            tool_choice: role === "agent_strong" ? "auto" : "required",
            // Several calls in one reply run as a batch (PLAN.md 2.5, batch.ts).
            parallel_tool_calls: true,
        });
        const cachedTokens = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
        console.log(`[Agent] usage: prompt=${data.usage?.prompt_tokens ?? "?"} cached=${cachedTokens} completion=${data.usage?.completion_tokens ?? "?"}`);
        return readCompletion(data);
    }

    type ObservationParts = {
        currentUrl?: string;
        hasImage: boolean;
        screenNote?: string;
        scrollPosition?: ScrollPosition;
        openTabs: AgentTabInfo[];
        elements?: LabeledElement[];
        domText?: string;
    };

    /**
     * The newest observation: everything that changes per step, which goes only in the last
     * message (PLAN.md 2.1). Page text is wrapped as untrusted (PLAN.md 1.2).
     */
    function observationText(o: ObservationParts): string {
        const parts: string[] = [o.currentUrl ? `Current URL: ${o.currentUrl}` : "Current page: a browser page (not a website)"];
        const mode = modeContext(o.hasImage);
        if (mode) parts.push(mode.trim());
        if (o.screenNote) parts.push(`Note: ${o.screenNote}`);
        if (o.scrollPosition) parts.push(`Scroll position: ${describeScrollPosition(o.scrollPosition)}`);
        if (o.openTabs.length > 0) {
            // Titles are written by the pages, so they are untrusted too.
            parts.push(`Open tabs:\n${untrusted(o.openTabs.map((t, i) => `  ${t.isAgentTab ? "[your tab] " : ""}Tab ${i + 1}: ${t.title || "Untitled"} — ${t.url}`).join("\n"), "tab titles")}`);
        }
        if (o.domText !== undefined) {
            parts.push(`Page snapshot (what's on screen, top to bottom; [number] = interactive element with its label):\n${untrusted(o.domText, o.currentUrl)}`);
        } else if (o.elements) {
            parts.push(`Interactive elements on screen (label, element):\n${untrusted(formatElementList(o.elements), o.currentUrl)}`);
        }
        return `The page now:\n${parts.join("\n")}${checklistContext()}${notesContext()}${pageTextNextCall}`;
    }

    /** What an observation turns into once a newer one exists (rule 1 in transcript.ts). */
    function observationPlaceholder(currentUrl: string | undefined): string {
        return `[Earlier page view omitted. It showed ${currentUrl ?? "a browser page"}.]`;
    }

    /** Rule 2 (transcript.ts): once the history is long, its old part becomes one summary. */
    async function compactIfLong(): Promise<void> {
        if (historySize(transcript) < COMPACT_AT_CHARS) return;
        const cut = compactionCut(transcript, COMPACT_KEEP_TURNS);
        if (cut === null) return;
        const old = transcript.messages.slice(0, cut);
        let summary: string | null = null;
        try {
            const data = await postJson(SUMMARY_ROLE, {
                messages: buildMessages([
                    { role: "system", content: summaryPrompt },
                    { role: "user", content: renderForSummary(old) },
                ]),
                reasoning: { effort: "low" },
                max_tokens: 2000,
            });
            summary = readCompletion(data).reply.trim() || null;
        } catch (error) {
            if (error instanceof AgentStoppedError || error instanceof AgentPausedError) throw error;
            console.warn("[Agent] Summary request failed; using a summary written by code:", error);
        }
        applyCompaction(transcript, cut, summary ?? fallbackSummary(old));
        changed();
        console.log(`[Agent] Summarised ${cut} earlier messages (${summary ? "model" : "code"} summary); history is now ${historySize(transcript)} chars.`);
    }

    /** The messages of the current request: from its task message on (the whole transcript if a summary replaced it). */
    function currentRequestMessages() {
        let from = 0;
        transcript.messages.forEach((m, i) => { if (m.role === "user" && m.kind === "task") from = i; });
        return transcript.messages.slice(from);
    }

    /** The optional verifier's verdict on a final answer (verifier.ts); null if the check fails (the answer is then accepted). */
    async function verifyAnswer(answer: string): Promise<Verdict | null> {
        emit("agent:action", "Checking that everything you asked for is done.");
        try {
            const data = await postJson("verifier", buildVerifierPayload(verifierPrompt, {
                requests: tasksOf(transcript.messages),
                checklist: transcript.checklist,
                notes: transcript.notes,
                steps: renderForSummary(currentRequestMessages(), 20_000),
                page: latestObservation(transcript),
                answer,
            }));
            const verdict = parseVerdict(data);
            console.log(`[Agent] Verifier: ${verdict ? (verdict.done ? "done" : `not done (${verdict.missing ?? ""})`) : "no usable verdict"}`);
            return verdict;
        } catch (error) {
            if (error instanceof AgentStoppedError || error instanceof AgentPausedError) throw error;
            console.warn("[Agent] Verifier failed; accepting the answer:", error);
            return null;
        }
    }

    /** What the UI says about the agent's own tab. */
    const getAgentSurfaceInfo = () => readAgentSurfaceInfo(tabs);
    /** The agent's own tab: its guest WebContents (or the on-screen New Tab page) and bounds in window space. */
    const getAgentSurface = () => readAgentSurface(tabs);


    type ScreenshotResult = {
        base64: string;
        w: number;
        h: number;
        winW: number;
        winH: number;
        elements: LabeledElement[];
        /** Told to the model when there's no (useful) screenshot this step. */
        note?: string;
        /** DOM mode's text snapshot of the page, sent instead of a screenshot. */
        domText?: string;
        /** Downscaled greyscale copy of the raw screenshot (no labels), for loop detection (loopDetector.ts). */
        thumb?: Thumb;
    };

    // ---- Safety (PLAN.md 1.2): masking, sensitive-page detection, approval gate (approvalGate.ts) ----

    const rawGate = createApprovalGate({ approvals, emit, getSurface: getAgentSurface, throwIfStopped });
    /** Time spent in `fn` is time the user had (an approval card, a takeover): kept out of the run's time budget. */
    async function userTime<T>(fn: () => Promise<T>): Promise<T> {
        const started = Date.now();
        try {
            return await fn();
        } finally {
            runState.userWaitMs += Date.now() - started;
        }
    }
    const gate: typeof rawGate = {
        ...rawGate,
        check: cmd => userTime(() => rawGate.check(cmd)),
        requestTakeover: (reason, source) => userTime(() => rawGate.requestTakeover(reason, source)),
    };
    const assessPageSafety = (surface: ActiveSurface, labels: LabelMap): Promise<PageSafety> => gate.assessPageSafety(surface, labels);

    // ---- Page actions (executor.ts): the approval gate runs inside `execute`, the single execution point ----

    const executor = createExecutor({
        tabs,
        emit,
        gate,
        getSurface: getAgentSurface,
        labels: () => currentLabels,
        throwIfStopped,
        sleep: sleepInterruptible,
    });

    /**
     * DOM mode's observation: the labelled elements and the visible text, as text. No frame
     * capture, so it's fast and works the same for a tab in the background.
     */
    async function takeDomSnapshot(): Promise<ScreenshotResult | null> {
        const MAX_RETRIES = 8;
        const RETRY_DELAY_MS = 750;
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            if (attempt > 0) await sleepInterruptible(RETRY_DELAY_MS, 100);
            const info = await getAgentSurfaceInfo();
            if (info?.mode === "internal") {
                currentLabels = new Map();
                return {
                    base64: "", w: 0, h: 0, winW: 0, winH: 0, elements: [],
                    note: `Your tab is showing a browser page (${info.url}) that you can't see or use. Use navigate to open a website in it.`,
                };
            }
            const surface = await getAgentSurface();
            if (!surface) {
                console.warn(`takeDomSnapshot: no agent surface (attempt ${attempt + 1}/${MAX_RETRIES})`);
                continue;
            }
            const region = surface.kind === "renderer" ? { x: surface.x, y: surface.y, w: surface.w, h: surface.h } : null;
            const extraction = await extractInteractiveElements(surface.wc, region);
            currentLabels = extraction.labels;
            const blocks = await extractVisibleText(surface.wc, region);
            // Passwords, card numbers, codes are masked before anything reaches a model.
            await assessPageSafety(surface, extraction.labels);
            const elements = maskElementDescriptions(extraction.elements, gate.sensitiveLabels());
            return {
                base64: "", w: 0, h: 0,
                winW: Math.round(extraction.surfaceW), winH: Math.round(extraction.surfaceH),
                elements,
                domText: maskSensitiveText(formatDomSnapshot(elements, blocks)),
            };
        }
        console.error("takeDomSnapshot: no agent surface after retries");
        return null;
    }

    async function takeScreenshot(): Promise<ScreenshotResult | null> {
        // Capture only the webview content so all coordinates are webview-relative.
        const MAX_RETRIES = 8;
        const RETRY_DELAY_MS = 750;
        const CAPTURE_TIMEOUT_MS = 3000;

        let webviewInfo: ActiveSurface | null = null;
        let image: Electron.NativeImage | null = null;
        let elements: LabeledElement[] = [];
        // Size of the space element boxes are positioned in (see ExtractionResult).
        let labelSurface: { w: number; h: number } | null = null;
        let safety: PageSafety | null = null;

        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            if (attempt > 0) {
                await new Promise<void>(resolve => setTimeout(resolve, RETRY_DELAY_MS));
            }
            const info = await getAgentSurfaceInfo();
            if (info?.mode === "internal") {
                currentLabels = new Map();
                return {
                    base64: "", w: 0, h: 0, winW: 0, winH: 0, elements: [],
                    note: `Your tab is showing a browser page (${info.url}) that you can't see or use. Use navigate to open a website in it.`,
                };
            }
            webviewInfo = await getAgentSurface();
            if (!webviewInfo) {
                console.warn(`takeScreenshot: no agent surface (attempt ${attempt + 1}/${MAX_RETRIES})`);
                continue;
            }
            if (TARGETING_MODE === "labels") {
                // Extract right before capturing so element boxes match the frame.
                const region = webviewInfo.kind === "renderer"
                    ? { x: webviewInfo.x, y: webviewInfo.y, w: webviewInfo.w, h: webviewInfo.h }
                    : null;
                const extraction = await extractInteractiveElements(webviewInfo.wc, region);
                currentLabels = extraction.labels;
                labelSurface = { w: extraction.surfaceW, h: extraction.surfaceH };
                safety = await assessPageSafety(webviewInfo, extraction.labels);
                elements = maskElementDescriptions(extraction.elements, gate.sensitiveLabels());
            } else {
                // Grid mode has no labeler pass; the scan still finds the fields to box out.
                safety = await assessPageSafety(webviewInfo, new Map());
            }
            // capturePage waits for a frame, and a tab that isn't on screen may never produce
            // one — so never wait on it indefinitely.
            const capture = webviewInfo.kind === "renderer"
                ? webviewInfo.wc.capturePage({
                    x: Math.round(webviewInfo.x),
                    y: Math.round(webviewInfo.y),
                    width: Math.max(1, Math.round(webviewInfo.w)),
                    height: Math.max(1, Math.round(webviewInfo.h)),
                })
                : webviewInfo.wc.capturePage();
            let captureTimer: NodeJS.Timeout | undefined;
            image = await Promise.race([
                capture.catch(() => null),
                new Promise<null>(resolve => { captureTimer = setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS); }),
            ]);
            clearTimeout(captureTimer);
            const imageSize = image?.getSize();
            if (image && imageSize && imageSize.width > 0 && imageSize.height > 0) {
                break; // Got a valid frame
            }
            image = null;
            // A tab that isn't on screen may not produce frames. Rather than stall, work
            // from the element list (which doesn't need a frame) for this step.
            // The same when a tab that claims to be on screen still produces nothing after all retries
            // (e.g. a popup tab that has not painted yet): a missing screenshot must not end the run.
            const lastAttempt = attempt === MAX_RETRIES - 1;
            if ((!webviewInfo.foreground || lastAttempt) && TARGETING_MODE === "labels" && labelSurface && labelSurface.w > 0) {
                console.warn(`takeScreenshot: ${webviewInfo.foreground ? "page" : "background tab"} produced no frame; continuing without a screenshot`);
                return {
                    base64: "", w: 0, h: 0,
                    winW: Math.round(labelSurface.w), winH: Math.round(labelSurface.h),
                    elements,
                    note: webviewInfo.foreground
                        ? "No screenshot this step (the page has not painted yet). Work from the element list, or wait a moment and look again."
                        : "No screenshot this step (your tab is in the background). Work from the element list, the scroll position and your notes.",
                };
            }
            console.warn(`takeScreenshot: capturePage returned an empty image, retrying... (attempt ${attempt + 1}/${MAX_RETRIES})`);
        }

        if (!webviewInfo || !image) {
            console.error("takeScreenshot: could not capture a valid screenshot after retries");
            return null;
        }

        // In label mode, use the page's own size (the labels' coordinate space) rather than
        // its view's box.
        const winW = Math.round(labelSurface?.w ?? webviewInfo.w);
        const winH = Math.round(labelSurface?.h ?? webviewInfo.h);
        const resized = image.resize({ width: 1200 });
        const w = resized.getSize().width;
        const h = resized.getSize().height;
        const capturedBase64 = resized.toDataURL();
        if (!capturedBase64 || capturedBase64 === "data:,") {
            console.error("takeScreenshot: toDataURL returned empty string");
            return null;
        }
        // Box out sensitive fields; on a sensitive page, or when masking can't be guaranteed
        // (payment iframes, closed shadow roots, ...), send no screenshot: fail closed.
        let rawBase64 = capturedBase64;
        if (webviewInfo.kind === "webview") {
            const scale = (w / winW) * (webviewInfo.wc.getZoomFactor() || 1);
            const shot = await prepareScreenshotForModel(capturedBase64, safety?.page, safety?.scan ?? null, { scale });
            if (!shot.ok || !shot.base64) {
                console.log(`[Agent] Screenshot withheld: ${shot.reason}`);
                const fallback = await takeDomSnapshot();
                if (!fallback) return null;
                return { ...fallback, note: `No screenshot this step (${shot.reason}); working from the masked text snapshot instead.` };
            }
            rawBase64 = shot.base64;
        }
        let processedBase64: string;
        if (TARGETING_MODE === "labels") {
            processedBase64 = await drawElementLabels(rawBase64, elements, w / winW, executor.cursor());
        } else {
            // Scale last click position from webview CSS pixels to resized-screenshot pixels.
            const lastCursorPos = executor.cursor();
            const cursorInShot = lastCursorPos
                ? { x: Math.round(lastCursorPos.x * (w / winW)), y: Math.round(lastCursorPos.y * (h / winH)) }
                : undefined;
            processedBase64 = await processScreenshotForAgent(rawBase64, cursorInShot);
        }

        // Save to disk for inspection, only when INDUS_DEBUG_SCREENSHOTS=1. Not awaited: off the hot path.
        if (process.env.INDUS_DEBUG_SCREENSHOTS === "1") {
            const savePath = join(tmpdir(), "indus-agent-screenshot.jpg");
            const imgData = processedBase64.replace(/^data:image\/\w+;base64,/, "");
            fsPromises.writeFile(savePath, Buffer.from(imgData, "base64")).catch((error) => console.warn("Debug screenshot write failed:", error));
        }

        // Taken from the capture before masking and labels: it never leaves the main process.
        const thumb = await screenshotThumb(capturedBase64);
        return { base64: processedBase64, w, h, winW, winH, elements, thumb };
    }

    /** Labels from this agent's latest screenshot. */
    let currentLabels: LabelMap = new Map();
    /** How the agent sees the page; see ObservationMode. Reset at the start of each run. */
    let observationMode: ObservationMode = DEFAULT_OBSERVATION_MODE;
    /** Set by view "screenshot_once": the next agent call gets a screenshot even in DOM mode. */
    let screenshotNextCall = false;

    /** Sets the mode and tells the sidebar, which shows each switch (and the mode a run starts in) as a line. */
    function setObservationMode(mode: ObservationMode): void {
        observationMode = mode;
        // Grid targeting always works from screenshots.
        emit("agent:mode", TARGETING_MODE === "labels" ? mode : "visual");
    }

    /** What a meta tool did: its result for the model, what goes into its action-log entry, its code-written sidebar line (PLAN.md 2.11), and whether the sidebar shows it. */
    type MetaOutcome = { result: string; parameters: Record<string, unknown>; line: string; announce: boolean };

    /** One handler per meta command type (the registry's meta tools); the compiler checks none is missing. */
    const metaHandlers: { [T in MetaCommand["type"]]: (cmd: Extract<MetaCommand, { type: T }>) => Promise<MetaOutcome> } = {
        "agent:write_notes": async cmd => ({
            parameters: { mode: cmd.mode, chars: cmd.text.length, ...(cmd.mode === "edit" ? { find: String(cmd.find ?? "").slice(0, 80) } : {}) },
            result: applyNotesCommand(cmd),
            line: "Saved a note",
            announce: true,
        }),
        // The checklist (PLAN.md 2.4): the sidebar shows it on its own, so no action line.
        "agent:plan": async cmd => {
            const items = normalizeChecklist(cmd.items);
            setChecklist(items);
            runState.maxChecklistItems = Math.max(runState.maxChecklistItems, items.length);
            const done = items.filter(i => i.done).length;
            return {
                result: items.length === 0 ? "checklist cleared" : `checklist saved (${done} of ${items.length} done); it is shown to you every step`,
                parameters: { items: items.length, done },
                line: "Updated the checklist",
                announce: false,
            };
        },
        "agent:read_page": async cmd => ({
            result: await applyReadPage(cmd.maxWords, cmd.wholePage),
            parameters: {
                ...(cmd.maxWords !== undefined ? { max_words: cmd.maxWords } : {}),
                ...(cmd.wholePage ? { whole_page: true } : {}),
            },
            line: "Read the page text",
            announce: true,
        }),
        // One tool for how the next steps see the page (PLAN.md 2.5): takes effect from the next observation.
        "agent:view": async cmd => {
            const parameters = { mode: cmd.mode };
            if (cmd.mode === "screenshot_once") {
                if (observationMode === "visual") {
                    return { result: "you already get a screenshot every step (screenshot_always); use view \"text\" to go back to the text snapshot", parameters, line: "Took a screenshot", announce: true };
                }
                screenshotNextCall = true;
                // The sidebar shows the one-off screenshot like a mode switch.
                emit("agent:mode", "screenshot");
                return { result: "your next step includes a screenshot (this time only)", parameters, line: "Took a screenshot", announce: true };
            }
            if (cmd.mode === "screenshot_always") {
                setObservationMode("visual");
                return { result: "every step now has a labelled screenshot; use view \"text\" to go back once you don't need it", parameters, line: "Changed how the page is viewed", announce: true };
            }
            screenshotNextCall = false;
            setObservationMode("dom");
            return { result: "steps now have a text snapshot of the page, no screenshot", parameters, line: "Changed how the page is viewed", announce: true };
        },
        // The takeover shows its own lines in the sidebar.
        "agent:request_takeover": async cmd => ({
            result: await gate.requestTakeover(cmd.reason, "model"),
            parameters: { reason: cmd.reason },
            line: "Handed control to the user",
            announce: false,
        }),
    };

    function runMetaCommand(cmd: MetaCommand): Promise<MetaOutcome> {
        // `metaHandlers[cmd.type]` takes exactly this command's type; TS can't correlate the two by itself.
        const handler = metaHandlers[cmd.type] as (cmd: MetaCommand) => Promise<MetaOutcome>;
        return handler(cmd);
    }

    let agentStopped = false;
    let agentPaused = false;
    let agentRunning = false;

    /**
     * Step budget per run, in model turns (PLAN.md 2.5): one model call = one turn (agent or
     * agent_strong), however many tool calls its reply carries. A turn interrupted by Pause before
     * its reply arrived doesn't count. Resume starts a fresh budget. When it runs out while the
     * agent is still making progress, it is extended (loopDetector.ts shouldExtendBudget, PLAN.md 2.8).
     */
    const MAX_TURNS_PER_TASK = 40;
    /** Time budget per run; time the user had (approval cards, takeovers) and pauses don't count. Extended with the turn budget. */
    const MAX_TASK_DURATION_MS = 5 * 60 * 1000;
    /** Unusable model replies in a row (no tool call, bad JSON, unknown tool) before the run fails. */
    const MAX_CONSECUTIVE_MISTAKES = 3;
    /** Loop escalation (PLAN.md 2.8): turns the stronger model takes per escalation, and escalations per run. */
    const STRONG_TURNS = 3;
    const MAX_STRONG_EPISODES = 2;
    /** DOM mutations during a turn's actions from which "looks the same" becomes "unknown" (loop detection fails open). */
    const LOOP_MUTATION_MIN = 1;

    /** Per-run counters. */
    type RunState = {
        turnCount: number;
        startedAt: number;
        consecutiveMistakes: number;
        verifierRejections: number;
        /** Largest checklist written during the run (the verifier's trigger). */
        maxChecklistItems: number;
        /** Budget: current limits, extensions used, checklist items done when the current stretch began. */
        turnLimit: number;
        timeLimitMs: number;
        extensions: number;
        checklistDoneAtStretch: number;
        /** Time the user had (approval cards, takeovers) and time paused: not counted against timeLimitMs. */
        userWaitMs: number;
        pausedMs: number;
        /** Loop detection (loopDetector.ts). */
        loop: LoopDetector;
        /** The last turn that ran page actions, waiting for the next observation to be judged. */
        pendingTurn: { before: PageFingerprint; actions: string[]; mutated: boolean } | null;
        /** Turns left for the stronger model, escalations so far, and whether it is on now. */
        strongTurnsLeft: number;
        strongEpisodes: number;
        strongActive: boolean;
        /** Times loop detection has asked the user for help this run. */
        stuckTakeovers: number;
    };
    const checklistDone = () => transcript.checklist.filter(i => i.done).length;
    const newRunState = (): RunState => ({
        turnCount: 0, startedAt: Date.now(), consecutiveMistakes: 0, verifierRejections: 0, maxChecklistItems: 0,
        turnLimit: MAX_TURNS_PER_TASK, timeLimitMs: MAX_TASK_DURATION_MS, extensions: 0, checklistDoneAtStretch: checklistDone(),
        userWaitMs: 0, pausedMs: 0,
        loop: createLoopDetector(), pendingTurn: null,
        strongTurnsLeft: 0, strongEpisodes: 0, strongActive: false, stuckTakeovers: 0,
    });
    /** Whether the page changed during the current turn's actions (DOM mutations, navigation, another tab). */
    let turnMutated = false;
    let runState: RunState = newRunState();
    /** How the last run ended, for the notice a Resume adds. */
    let lastEnd: AgentRunStatus | null = null;
    let lastError: string | undefined;

    function setAgentStopped(v: boolean) {
        agentStopped = v;
        if (v) gate.abortPending();
        if (v && pendingFetchAbortController) {
            pendingFetchAbortController.abort();
            pendingFetchAbortController = null;
        }
    }
    function isAgentStopped(): boolean { return agentStopped; }
    function setAgentPaused(v: boolean) {
        agentPaused = v;
        // Abort in-flight network calls so pause takes effect immediately.
        if (v && pendingFetchAbortController) {
            pendingFetchAbortController.abort();
            pendingFetchAbortController = null;
        }
    }

    /** Pauses the loop until unpaused or stopped. Returns true if the agent was stopped. */
    async function waitIfPaused(): Promise<boolean> {
        const started = Date.now();
        while (agentPaused && !agentStopped) {
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        runState.pausedMs += Date.now() - started;
        return agentStopped;
    }

    /** Longest wait for a navigation a click started (ad-heavy pages may never stop loading). */
    const PAGE_LOAD_TIMEOUT_MS = 5000;

    /** Waits until the main frame finishes loading or `timeoutMs` passes, whichever comes first. */
    async function waitForPageLoad(wc: Electron.WebContents, timeoutMs: number): Promise<void> {
        const end = Date.now() + timeoutMs;
        while (!wc.isDestroyed() && wc.isLoadingMainFrame() && Date.now() < end) {
            await sleepInterruptible(Math.min(100, end - Date.now()), 50);
        }
    }

    /**
     * After an action: waits until the agent's page has had no DOM change or navigation
     * for SETTLE_QUIET_MS (counted from `since`, the action's end) and isn't loading,
     * capped at SETTLE_CAP_MS (pageActivity.ts). A page that is already still returns
     * in about SETTLE_QUIET_MS. Stop / Pause interrupt it.
     */
    async function waitForPageToSettle(since: number): Promise<void> {
        throwIfStopped();
        const surface = await getAgentSurface();
        if (!surface || surface.kind !== "webview") {
            // The New Tab page (part of the browser window) has no page observer.
            await sleepInterruptible(Math.max(0, SETTLE_QUIET_MS - (Date.now() - since)), 25);
            return;
        }
        const started = Date.now();
        const outcome = await waitForSettle(surface.wc, { since, check: throwIfStopped });
        if (outcome === "cap") console.log(`[Agent] Page still changing after ${SETTLE_CAP_MS}ms; continuing anyway.`);
        else console.log(`[Agent] Page settled after ${Date.now() - started}ms.`);
    }

    /**
     * After a scroll (or a key that may scroll): polls the scroll position until two reads
     * in a row agree, instead of a fixed wait for smooth scrolling. Returns the last read.
     */
    async function waitForScrollToStop(wc: Electron.WebContents, before: ScrollPosition): Promise<ScrollPosition | undefined> {
        const start = Date.now();
        let previous: ScrollPosition | undefined;
        while (true) {
            throwIfStopped();
            const current = await getScrollPosition(wc);
            if (!current) return previous;
            const state = scrollPollState({
                before: before.y,
                previous: previous ? previous.y : null,
                current: current.y,
                elapsedMs: Date.now() - start,
                noMoveGraceMs: SCROLL_NO_MOVE_GRACE_MS,
                capMs: SCROLL_POLL_CAP_MS,
            });
            if (state !== "wait") return current;
            previous = current;
            await sleepInterruptible(SCROLL_POLL_MS, 25);
        }
    }

    /** One tool call (PLAN.md 2.5) as it ran: what loop detection keys a turn's actions by (loopDetector.ts actionKey). */
    type PastAction = { tool: string; parameters: Record<string, unknown>; result?: string };

    // ---- One model turn's tool calls (PLAN.md 2.5): run as a batch under batch.ts's rules ----

    /** One tool call of a turn, read against the turn's observation. `id` is the model's call id. */
    type TurnCall = { id: string; parsed: CallOutcome };

    const turnCallToolName = (c: TurnCall): string | undefined => c.parsed.status === "mistake" ? c.parsed.toolName : c.parsed.tool.name;

    /** The call's class in the batch (batch.ts). An end tool with unusable arguments is a mistake to report, not the end of the task. */
    const classifyTurnCall = (c: TurnCall): CallClass => classifyCall(turnCallToolName(c), c.parsed.status === "ok");

    /** Where the agent is and how much its page has changed so far; read before and after each call. */
    async function readPageState(): Promise<PageState> {
        const surface = await getAgentSurface();
        const openTabs = await tabs.listTabs().catch(() => [] as AgentTabInfo[]);
        const own = openTabs.find(t => t.isAgentTab);
        const wc = surface?.kind === "webview" && !surface.wc.isDestroyed() ? surface.wc : null;
        const activity = wc ? pageActivity(wc) : { mutationCount: 0, navigations: 0 };
        return {
            tabId: own?.id ?? null,
            wcId: wc?.id ?? null,
            url: wc ? wc.getURL() : own?.url ?? null,
            mutationCount: activity.mutationCount,
            navigations: activity.navigations,
        };
    }

    /**
     * Runs one call of a batch (never an end call: the loop honours those). `record` gets the
     * call's past-actions entry (loop detection keys the turn's actions by it).
     */
    async function runTurnCall(c: TurnCall, record: (action: PastAction) => void): Promise<BatchCallOutcome> {
        const p = c.parsed;
        if (p.status === "mistake") {
            record({ tool: p.toolName ?? "(none)", parameters: {}, result: p.message });
            return { result: p.message, failed: true, pageChange: null };
        }
        const toolName = p.tool.name;

        // An inline `note` on an action goes straight into the notepad, so the agent can
        // record what it saw on this screen without spending a call on write_notes.
        // It's left out of the action log since the notepad already shows it.
        const { note: rawNote, ...actionArgs } = p.args;
        const inlineNote = typeof rawNote === "string" ? rawNote.trim() : "";
        let noteFailure: string | undefined;
        if (inlineNote && toolName !== "write_notes") {
            const noteResult = applyNotesCommand({ type: "agent:write_notes", text: inlineNote, mode: "append" });
            if (noteResult.startsWith("failed")) noteFailure = `note not saved: ${noteResult}`;
        }
        const withNoteFailure = (result: string | undefined) => [result, noteFailure].filter(Boolean).join("; ");

        if (p.status === "failed") {
            // A well-formed call that can't be carried out (its label isn't on screen): fed back
            // as its result; not counted as a mistake, but it stops the batch.
            console.warn(`[Agent] ${p.message}`);
            const result = withNoteFailure(p.message);
            record({ tool: toolName, parameters: actionArgs, result });
            return { result, failed: true, pageChange: null };
        }
        const { call } = p;
        if (call.kind === "end") throw new Error("unreachable: end calls are honoured by the loop, not run in the batch");

        if (call.kind === "meta") {
            // Meta tools (notepad, read_page, how the next step sees the page, takeover) don't act
            // on the page, so they skip the approval gate and the settle wait.
            const outcome = await runMetaCommand(call.command);
            console.log(`[Agent] ${toolName}: ${outcome.result}`);
            const result = withNoteFailure(outcome.result);
            record({ tool: toolName, parameters: outcome.parameters, result });
            const failed = isFailureResult(outcome.result);
            if (outcome.announce) emit("agent:action", failed ? `${outcome.line} → ${feedResult(outcome.result)}` : outcome.line);
            // The user had the page to themselves: whatever comes next was planned for the old page.
            const pageChange = call.command.type === "agent:request_takeover" && !failed ? "the user had control of the page" : null;
            return { result, failed, pageChange };
        }
        return runActionCall(call.command, toolName, actionArgs, noteFailure, record);
    }

    /** Runs one page action (approval gate inside the executor), lets the page settle and measures whether it changed. */
    async function runActionCall(
        cmd: ActionCommand, toolName: string, actionArgs: Record<string, unknown>,
        noteFailure: string | undefined, record: (action: PastAction) => void,
    ): Promise<BatchCallOutcome> {
        throwIfStopped();
        console.log("Executing command:", cmd);
        const activeSurface = await getAgentSurface();
        const webview = activeSurface?.kind === "webview" && !activeSurface.wc.isDestroyed() ? activeSurface.wc : null;
        // Watch the page for changes from before the action, so ones that happen instantly are
        // seen by the settle wait below and by the page-change check (pageActivity.ts).
        if (webview) armPageActivity(webview);
        const before = await readPageState();
        const scrollBefore = webview && (cmd.type === "agent:scroll" || cmd.type === "agent:keypress") ? await getScrollPosition(webview) : undefined;
        // fill / select_option report what the field now holds, so the agent can check without a screenshot.
        const executed = await executor.execute(cmd);
        let actionResult = executed.result;
        const actionEndedAt = Date.now();
        throwIfStopped();

        // After a click, capture what element is now focused so the LLM
        // can confirm the click landed on a search/input box and won't re-click it.
        // Not when the approval gate held the action back: its result says why.
        if (!executed.ran) {
            // Nothing happened on the page.
        } else if ((cmd.type === "agent:scroll" || cmd.type === "agent:keypress") && scrollBefore) {
            // Report where the scroll ended up (keys like PageDown/Space/End scroll too),
            // so the agent knows what it has already looked at.
            const surface = await getAgentSurface();
            const scrollAfter = surface?.kind === "webview" ? await waitForScrollToStop(surface.wc, scrollBefore) : undefined;
            if (scrollAfter && (cmd.type === "agent:scroll" || Math.abs(scrollAfter.y - scrollBefore.y) >= 2)) {
                actionResult = describeScrollChange(scrollBefore, scrollAfter, cmd.type === "agent:scroll" && !!cmd.element);
            }
        } else if (cmd.type === "agent:click") {
            // A click that opened a new tab moves the agent into it (the UI does that).
            const newTab = trackOwnTab(await tabs.listTabs().catch(() => [] as AgentTabInfo[]));
            if (newTab) {
                console.log(`[Agent] Click opened a new tab; continuing there: ${newTab.url}`);
                // The new tab's webview takes a moment to attach before it can load.
                let surface: ActiveSurface | null = null;
                for (let i = 0; i < 10 && !surface; i++) {
                    surface = await getAgentSurface();
                    if (!surface) await sleepInterruptible(200, 50);
                }
                if (surface) await waitForPageLoad(surface.wc, PAGE_LOAD_TIMEOUT_MS);
                actionResult = `opened a new tab (${newTab.url}); you are now working in that tab, and your previous tab is still open`;
            }
            // If the click started a navigation, let it finish — but not for longer than
            // PAGE_LOAD_TIMEOUT_MS, since ad-heavy pages may never stop loading.
            const clickedSurface = newTab ? null : await getAgentSurface();
            if (clickedSurface) await waitForPageLoad(clickedSurface.wc, PAGE_LOAD_TIMEOUT_MS);
            // Re-read the surface: the navigation may have swapped the main frame.
            const webviewInfo = newTab ? null : await getAgentSurface();
            if (webviewInfo) {
                // Frame-level call: WebContents.executeJavaScript would wait for the load to finish.
                actionResult = await runInMainFrame<string>(webviewInfo.wc, `
                    (() => {
                        const el = document.activeElement;
                        if (!el || el === document.body || el === document.documentElement) return "focused: nothing";
                        const tag = el.tagName.toLowerCase();
                        const type = el.getAttribute('type') || '';
                        const placeholder = el.getAttribute('placeholder') || '';
                        const role = el.getAttribute('role') || '';
                        const id = el.id ? '#' + el.id : '';
                        const name = el.getAttribute('name') || '';
                        const parts = [tag];
                        if (type) parts.push('[type=' + type + ']');
                        if (id) parts.push(id);
                        if (name) parts.push('[name=' + name + ']');
                        if (role) parts.push('[role=' + role + ']');
                        if (placeholder) parts.push('placeholder="' + placeholder + '"');
                        return 'focused: ' + parts.join('');
                    })()
                `, 2000);
            }
        }

        const element = "element" in cmd ? cmd.element : undefined;
        const resultText = [actionResult, noteFailure].filter(Boolean).join("; ");
        record({
            tool: toolName,
            parameters: element ? { ...actionArgs, element } : actionArgs,
            ...(resultText ? { result: resultText } : {}),
        });
        if (!executed.ran) {
            // Held back by the approval gate, or denied by the user: nothing happened on the page.
            return { result: actionResult ?? "not run", failed: true, pageChange: null };
        }

        // Let the page settle before the next call (or the next observation), then see whether
        // it changed enough that the rest of the batch was planned against a stale page.
        await waitForPageToSettle(actionEndedAt);
        const after = await readPageState();
        const pageChange = detectPageChange(before, after);
        // Loop detection's second signal: anything at all changed (a colour, a style) counts.
        if (detectPageChange(before, after, LOOP_MUTATION_MIN)) turnMutated = true;
        if (pageChange) console.log(`[Agent] ${toolName}: ${pageChange}`);
        // The sidebar line (PLAN.md 2.11): the action as code writes it, and what it did.
        const failed = isFailureResult(actionResult);
        const outcomeText = failed ? feedResult(actionResult ?? "failed") : pageChange ? feedResult(pageChange) : cmd.type === "agent:scroll" && actionResult ? feedResult(actionResult) : "done";
        emit("agent:action", `${describeAction(cmd, gate.sensitiveLabels())} → ${outcomeText}`);
        // Labels are renumbered every step, so the result names the element the action hit.
        const shown = element ? `${resultText || "done"} (element: ${element.length > 150 ? `${element.slice(0, 149)}…` : element})` : resultText || "done";
        return { result: shown, failed, pageChange };
    }

    /** A result as one short phrase for a sidebar line. */
    const feedResult = (text: string): string => {
        const flat = text.replace(/\s+/g, " ").trim();
        return flat.length > 90 ? `${flat.slice(0, 89)}…` : flat;
    };

    // ---- Runs: one loop over the conversation's transcript ----

    const clipText = (text: string, max: number) => {
        const flat = text.trim();
        return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };

    /** The task message: the first request as is, a follow-up framed against the conversation above. */
    function taskMessage(instruction: string): string {
        const followUp = transcript.messages.some(m => m.role === "user" && (m.kind === "task" || m.kind === "summary"));
        if (!followUp) return `User task: "${instruction}"`;
        return [
            `New message from the user in this conversation: "${instruction}"`,
            "Read it in light of everything above: it may correct, add to or replace an earlier request (e.g. after \"buy wireless earphones and AAA batteries\" was stopped part-way, \"my bad, I meant wired earphones\" means wired earphones, and still the batteries). Don't redo what is already done unless the message changes it; undo anything it makes wrong. If it is unrelated to earlier requests, just do it.",
        ].join("\n");
    }

    /** Chat turns the agent wasn't part of, as one message. */
    function chatContextMessage(turns: ChatTurn[]): string {
        const shown = turns.slice(-20).map(t => `${t.role === "user" ? "User" : "Assistant"}: ${clipText(t.content, 1500)}`);
        return `Earlier in this conversation, outside your runs, the user chatted with the assistant (no browser actions were taken for these):\n${shown.join("\n")}`;
    }

    /** The notice a Resume adds, by how the run ended. */
    function resumeNotice(reason?: string): string {
        const why = reason ? clipText(reason, 200) : lastEnd === "budget" ? "after using up its step budget"
            : lastEnd === "stuck" ? "because it seemed stuck: its recent actions didn't seem to change the page; try a different approach"
            : `because of an error${lastError ? ` (${clipText(lastError, 200)})` : ""}`;
        return `The run stopped ${why}, and the user pressed Resume. Continue the task from where you left off. Look at the page first: it may have changed, and an interrupted action may or may not have happened.`;
    }

    /** Starts a run (or a resume): resets the per-run state; the transcript carries over. */
    function beginRun(replacement?: AgentTranscript): void {
        if (agentRunning) {
            throw new Error("Agent is already running. Stop the current run before starting a new one.");
        }
        if (replacement !== undefined) {
            if (!isTranscript(replacement)) throw new Error("Not a valid agent transcript.");
            transcript = replacement;
        }
        agentRunning = true;
        agentStopped = false;
        agentPaused = false;
        lastOwnTabId = undefined;
        gate.resetForRun();
        executor.resetCursor();
        pageTextNextCall = "";
        screenshotNextCall = false;
        setObservationMode(DEFAULT_OBSERVATION_MODE);
        runState = newRunState();
        // A turn an earlier run left open (Stop, a crash) gets its results first.
        closeOpenTurn(transcript);
        // The sidebar shows the conversation's notepad and checklist as the transcript has them.
        emit("agent:notes", transcript.notes);
        emit("agent:plan", transcript.checklist);
        changed();
    }

    async function run(instruction: string, opts: AgentRunOptions = {}): Promise<AgentRunResult> {
        beginRun(opts.transcript);
        return guardedLoop(() => {
            if (opts.chatContext && opts.chatContext.length > 0) appendUserNote(transcript, "chat", chatContextMessage(opts.chatContext));
            appendTask(transcript, taskMessage(instruction));
            changed();
        });
    }

    async function resume(opts: { transcript?: AgentTranscript; reason?: string } = {}): Promise<AgentRunResult> {
        beginRun(opts.transcript);
        return guardedLoop(() => {
            // The same request goes on, so its checklist still counts for the verifier.
            runState.maxChecklistItems = transcript.checklist.length;
            appendUserNote(transcript, "notice", resumeNotice(opts.reason));
            changed();
        });
    }

    /** Runs the loop; an error ends the run but keeps the transcript, so it can be resumed (PLAN.md 2.7). */
    async function guardedLoop(prepare: () => void): Promise<AgentRunResult> {
        let result: AgentRunResult;
        try {
            prepare();
            result = await runLoop();
        } catch (error) {
            if (error instanceof AgentStoppedError) {
                console.log("[Agent] Stopped by user.");
                result = { answer: "", status: "stopped", resumable: false };
            } else if (error instanceof AgentPausedError) {
                // Pause escaped the loop: block until resumed or stopped.
                await waitIfPaused();
                result = { answer: "", status: "stopped", resumable: false };
            } else {
                const message = error instanceof AgentTabClosedError ? "the agent's tab was closed"
                    : error instanceof Error ? error.message : String(error ?? "Unknown agent error");
                console.error("[Agent] Run failed:", error);
                result = { answer: "", status: "failed", error: message, resumable: true };
            }
        } finally {
            // A turn cut short (error, Stop) gets its results: "interrupted" for the call that was running.
            if (closeOpenTurn(transcript) > 0) changed();
            agentStopped = false;
            agentPaused = false;
            agentRunning = false;
        }
        lastEnd = result.status;
        lastError = result.error;
        return result;
    }

    // ---- Loop detection and escalation (PLAN.md 2.8, loopDetector.ts) ----

    /**
     * The page state an observation shows, from what the agent receives anyway (no extra page script):
     * its tab and URL plus the text snapshot, or in screenshot mode the element list and a thumbnail
     * of the raw screenshot.
     */
    function observationFingerprint(r: ScreenshotResult, url: string | undefined, openTabs: AgentTabInfo[]): PageFingerprint {
        const own = openTabs.find(t => t.isAgentTab);
        const where = `${own?.id ?? "?"} ${url ?? own?.url ?? "(no page)"}`;
        const elementList = formatElementList(r.elements);
        const note = r.note ?? "";
        if (r.base64) return fingerprint(where, "visual", `${note}\n${elementList}`, elementList, r.thumb);
        return fingerprint(where, "dom", `${note}\n${r.domText ?? elementList}`, elementList);
    }

    /** Back to the regular model after the stronger one's turns; the sidebar says so. */
    function endStrongEpisode(state: RunState): void {
        if (!state.strongActive) return;
        state.strongActive = false;
        state.strongTurnsLeft = 0;
        console.log("[Agent] Loop escalation: back to the regular model.");
        emit("agent:action", "Switching back to the regular model.");
    }

    /**
     * Acts on a loop-detection stage (no model call of its own):
     * - nudge: a hedged notice in the transcript ("seem": the check can be wrong);
     * - strong: the stronger model takes the next STRONG_TURNS turns on the same transcript, with a
     *   fresh screenshot (the caller takes it), at most MAX_STRONG_EPISODES times per run;
     * - stop: asks the user through the takeover card ("Done, continue"); the second time in a run,
     *   the run ends as stuck (resumable).
     * Returns what the loop does next.
     */
    async function escalate(state: RunState, verdict: LoopVerdict, actions: string[]): Promise<"go_on" | "strong" | "observe_again" | "stuck"> {
        const what = clipText(actions.join(" + "), 160);
        console.log(`[Agent] Loop escalation: ${verdict.stage} after ${verdict.streak} repeats (${what}).`);
        if (verdict.stage === "nudge" || (verdict.stage === "strong" && state.strongEpisodes >= MAX_STRONG_EPISODES)) {
            appendUserNote(transcript, "notice", `Your last ${verdict.streak} actions SEEM to have had no effect: the page looked the same afterwards, or you came back the same way to a page you had already been on (latest: ${what}). This check can be wrong (pages that change only visually, or keep changing on their own), but if nothing is happening, try something different: another element, the keyboard, navigating directly, or view "screenshot_once" to see what is going on.`);
            changed();
            emit("agent:action", "My last few actions seem to have had no effect; trying something different.");
            return "go_on";
        }
        if (verdict.stage === "strong") {
            state.strongEpisodes++;
            state.strongTurnsLeft = STRONG_TURNS;
            state.strongActive = true;
            appendUserNote(transcript, "notice", `Your recent actions still SEEM to have had no effect (${verdict.streak} repeats; latest: ${what}). This step includes a fresh screenshot: look at it closely, work out why the page isn't responding, and take a clearly different approach. If the task can't be done this way, say why in your final answer.`);
            changed();
            emit("agent:action", "My last actions seem to have had no effect, so a stronger model is taking over for a few steps.");
            return "strong";
        }
        // stop
        endStrongEpisode(state);
        if (state.stuckTakeovers > 0) return "stuck";
        state.stuckTakeovers++;
        const result = await gate.requestTakeover(`I seem to be stuck: my last ${STOP_AT} tries didn't seem to change the page. Please do the step I'm stuck on in my tab (or check what is wrong), then click Done and I'll carry on.`, "stuck");
        if (isFailureResult(result)) return "stuck";
        state.loop.resetStreak();
        appendUserNote(transcript, "notice", `Your recent actions seemed to have no effect, so the user was asked to help. Result: ${result}`);
        changed();
        return "observe_again";
    }

    async function runLoop(): Promise<AgentRunResult> {
        const stopped = (): AgentRunResult => ({ answer: "", status: "stopped", resumable: false });
        const state = runState;
        while (true) {
            try {
                if (agentStopped) return stopped();
                if (await waitIfPaused()) return stopped();

                const activeMs = Date.now() - state.startedAt - state.userWaitMs - state.pausedMs;
                if (state.turnCount >= state.turnLimit || activeMs > state.timeLimitMs) {
                    // Out of budget: carry on for a while if the agent is still getting somewhere (PLAN.md 2.8).
                    const decision = shouldExtendBudget({
                        extensionsUsed: state.extensions,
                        checklistDoneAtStretchStart: state.checklistDoneAtStretch,
                        checklistDoneNow: checklistDone(),
                        recentProductive: state.loop.productiveTurns(PROGRESS_WINDOW),
                        streak: state.loop.streak(),
                    });
                    if (!decision.extend) {
                        console.error(`[Agent] Step/time budget used up after ${state.turnCount} turns (${Math.round(activeMs / 1000)}s); not extended: ${decision.why}.`);
                        emit("agent:warn", `The agent stopped after ${state.turnCount} steps without finishing. Press Resume to let it continue.`);
                        return { answer: "", status: "budget", resumable: true };
                    }
                    state.extensions++;
                    state.turnLimit = state.turnCount + BUDGET_EXTENSION_TURNS;
                    state.timeLimitMs = activeMs + BUDGET_EXTENSION_MS;
                    state.checklistDoneAtStretch = checklistDone();
                    console.log(`[Agent] Budget extended (${state.extensions}): ${decision.why}.`);
                    emit("agent:action", `Still making progress, so I'm taking up to ${BUDGET_EXTENSION_TURNS} more steps.`);
                }
                throwIfStopped();
                await compactIfLong();

                // DOM mode sends a text snapshot; a screenshot only in visual mode, when the agent asked
                // for one, or for the stronger model's turns (loop escalation).
                const wantsImage = TARGETING_MODE !== "labels" || observationMode === "visual" || screenshotNextCall || state.strongTurnsLeft > 0;
                const observe = wantsImage ? takeScreenshot : takeDomSnapshot;
                let screenshotResult = await observe();
                if (!screenshotResult) {
                    // Give the webview one more chance — wait an extra second and retry once.
                    console.warn("Failed to observe the page, waiting 2s before one final retry...");
                    await sleepInterruptible(2000, 100);
                    screenshotResult = await observe();
                }
                if (!screenshotResult) {
                    throw new Error("Failed to observe the page after all retries.");
                }
                throwIfStopped();

                const activeSurface = await getAgentSurface();
                const currentUrl = activeSurface?.kind === "webview" ? activeSurface.wc.getURL() : undefined;
                const openTabs = await tabs.listTabs().catch(() => [] as AgentTabInfo[]);
                trackOwnTab(openTabs);

                // Loop detection (PLAN.md 2.8): judge the last turn that acted on the page against this observation.
                let pageNow = observationFingerprint(screenshotResult, currentUrl, openTabs);
                const pending = state.pendingTurn;
                state.pendingTurn = null;
                const verdict = pending ? state.loop.record({ ...pending, after: pageNow }) : null;
                if (pending && verdict) {
                    console.log(`[Agent] Loop check: ${verdict.kind}${verdict.repeat ? " (repeat)" : ""}, streak ${verdict.streak}, mutated=${pending.mutated}: ${clipText(pending.actions.join(" + "), 200)}`);
                }
                // The stronger model hands back after its turns, or as soon as one of them got somewhere.
                if (state.strongActive && (state.strongTurnsLeft === 0 || verdict?.kind === "productive")) {
                    endStrongEpisode(state);
                }
                if (verdict?.stage) {
                    const outcome = await escalate(state, verdict, pending!.actions);
                    if (outcome === "stuck") {
                        emit("agent:warn", "The agent seems stuck: its recent actions didn't seem to change the page. Press Resume to let it try again, or send a message telling it what to do differently.");
                        return { answer: "", status: "stuck", resumable: true };
                    }
                    if (outcome === "observe_again") continue; // The user had the page: look again before the next turn.
                    if (outcome === "strong" && !screenshotResult.base64) {
                        // The stronger model gets a fresh screenshot with its first turn.
                        const shot = await takeScreenshot();
                        throwIfStopped();
                        if (shot) {
                            screenshotResult = shot;
                            pageNow = observationFingerprint(shot, currentUrl, openTabs);
                        }
                    }
                }
                const { base64: screenshot, w: ssW, h: ssH, winW, winH, elements, note: screenNote, domText } = screenshotResult;
                const scrollPosition = activeSurface?.kind === "webview" ? await getScrollPosition(activeSurface.wc) : undefined;
                // Watch the page from the observation on, so the batch's page-change check
                // (batch.ts) compares against a page whose backlog of changes was already counted.
                if (activeSurface?.kind === "webview" && !activeSurface.wc.isDestroyed()) armPageActivity(activeSurface.wc);

                appendObservation(transcript, observationText({
                    currentUrl, hasImage: !!screenshot, screenNote, scrollPosition, openTabs,
                    elements: TARGETING_MODE === "labels" ? elements : undefined, domText,
                }), observationPlaceholder(currentUrl), screenshot || undefined);
                changed();

                const role: AgentRole = state.strongTurnsLeft > 0 ? "agent_strong" : "agent";
                const response = await callModel(role);
                pageTextNextCall = "";
                screenshotNextCall = false;
                throwIfStopped();
                state.turnCount++;
                if (role === "agent_strong") state.strongTurnsLeft--;

                const toolCalls = uniqueCallIds(transcript, response.toolCalls);
                appendAssistant(transcript, response.reply || (toolCalls.length > 0 ? "" : "(empty reply)"), toolCalls, response.reasoningDetails);
                changed();
                // The model's own sentence before its calls (PLAN.md 2.11); some models send none, then the feed shows only the code lines.
                const narration = (response.reply ?? "").trim();
                if (narration) emit("agent:narration", narration.length > 800 ? `${narration.slice(0, 799)}…` : narration);

                // All of the reply's tool calls, in order (PLAN.md 2.5), each read against
                // this turn's observation. No call at all is a model mistake like a bad one.
                const ctx = { elements, winW, winH, ssW, ssH };
                const turnCalls: TurnCall[] = toolCalls.length > 0
                    ? toolCalls.map(raw => ({ id: raw.id, parsed: TOOL_REGISTRY.parseCall(raw, response.reply, ctx) }))
                    : [{ id: "", parsed: TOOL_REGISTRY.parseCall(null, response.reply, ctx) }];
                console.log(`Agent selected ${turnCalls.length === 1 ? "tool" : `${turnCalls.length} tools`}:`, toolCalls.map(c => `${c.name} ${c.arguments}`).join(" | ") || "(none)");

                // Model mistakes (no tool call, malformed or invalid arguments, unknown tool, bad
                // coordinates) are fed back as results so it can correct itself (PLAN.md 2.7, 3.3).
                // Only a run of turns that start with one ends the run.
                const first = turnCalls[0].parsed;
                if (first.status === "mistake") {
                    state.consecutiveMistakes++;
                    console.warn(`[Agent] Bad reply ${state.consecutiveMistakes}/${MAX_CONSECUTIVE_MISTAKES}: ${first.message}`);
                } else {
                    state.consecutiveMistakes = 0;
                }

                // Run the calls under the batch rules (batch.ts): stop after a failure or a page
                // change; every action passes the approval gate on its own (executor). Each call's
                // result goes into the transcript as soon as it is decided (a native `tool` message
                // with its call id), so a Pause or an error mid-batch keeps what already happened.
                const recorded = new Map<number, PastAction>();
                // The page actions this turn ran or tried (failed and denied ones too), for loop detection.
                const turnActions: string[] = [];
                turnMutated = false;
                const batch = await runBatch(turnCalls, {
                    classify: classifyTurnCall,
                    name: c => turnCallToolName(c) ?? "an invalid call",
                    run: (c, index) => {
                        if (c.id) {
                            transcript.runningCallId = c.id;
                            changed();
                        }
                        return runTurnCall(c, action => recorded.set(index, action));
                    },
                    onEntry: entry => {
                        if (entry.status === "end") return;
                        const action = recorded.get(entry.index);
                        if (action && entry.status !== "not_run" && entry.call.parsed.status !== "mistake" && classifyTurnCall(entry.call) === "page") {
                            turnActions.push(actionKey(action.tool, action.parameters));
                        }
                        if (entry.call.id) appendToolResult(transcript, entry.call.id, turnCallToolName(entry.call) ?? "unknown", entry.result);
                        else appendUserNote(transcript, "notice", entry.result); // No tool call to answer.
                        changed();
                    },
                });
                throwIfStopped();
                state.pendingTurn = turnActions.length > 0 ? { before: pageNow, actions: turnActions, mutated: turnMutated } : null;
                if (batch.failed || batch.pageChange) {
                    const skipped = batch.entries.filter(e => e.status === "not_run").length;
                    if (skipped > 0) console.log(`[Agent] Batch stopped (${batch.pageChange ?? "a call failed"}); ${skipped} call(s) not run.`);
                }
                if (state.consecutiveMistakes >= MAX_CONSECUTIVE_MISTAKES) {
                    throw new Error(`The agent model sent ${state.consecutiveMistakes} unusable replies in a row (last: ${first.status === "mistake" ? first.message : "?"})`);
                }

                if (batch.end) {
                    const endCall = batch.end.call.parsed;
                    if (endCall.status !== "ok" || endCall.call.kind !== "end") throw new Error("unreachable: the batch's end call is a valid end tool");
                    const endId = batch.end.call.id;
                    const cmd = endCall.call.command;
                    if (cmd.type === "agent:final_answer") {
                        console.log("Agent final answer:", cmd.text);
                        const answer = humanizeFinalAnswer(cmd.text || "");
                        // Long or risky runs get their answer checked against the whole request (verifier.ts).
                        if (state.verifierRejections < MAX_VERIFIER_REJECTIONS
                            && shouldVerify({ maxChecklistItems: state.maxChecklistItems, gateFired: gate.firedThisRun() })) {
                            const verdict = await verifyAnswer(answer);
                            if (verdict && !verdict.done) {
                                state.verifierRejections++;
                                const remaining = verdict.missing?.trim() || "part of the request";
                                console.log(`[Agent] Final answer rejected (${state.verifierRejections}/${MAX_VERIFIER_REJECTIONS}); remaining: ${remaining}`);
                                appendToolResult(transcript, endId, "final_answer", `rejected: a check found the request isn't fully done yet. Still to do: ${remaining}. Continue with that (if it truly can't be done, explain why in your final answer), then call final_answer again.`);
                                changed();
                                emit("agent:action", `Not finished yet — still to do: ${remaining}`);
                                continue;
                            }
                        }
                        appendToolResult(transcript, endId, "final_answer", "your answer was shown to the user; this request is finished");
                        changed();
                        return { answer, status: "done", resumable: false };
                    }
                    console.log("Agent warning:", cmd.message);
                    appendToolResult(transcript, endId, "warn", "your warning was shown to the user; the run ended");
                    changed();
                    emit("agent:warn", cmd.message || "Agent returned a warning.");
                    return { answer: "", status: "warned", resumable: false };
                }
            } catch (error) {
                if (error instanceof AgentPausedError) {
                    // The turn in progress gets its results; the next turn starts from a fresh look at the page.
                    if (closeOpenTurn(transcript) > 0) changed();
                    if (await waitIfPaused()) return stopped();
                    continue;
                }
                throw error;
            }
        }
    }

    return {
        run,
        resume,
        getTranscript: () => transcript,
        setStopped: setAgentStopped,
        setPaused: setAgentPaused,
        isStopped: isAgentStopped,
    };
}
