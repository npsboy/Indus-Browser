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
    type ActionCommand, type CallOutcome, type MetaCommand, type ReadNotesCommand, type WriteNotesCommand,
} from "./tools";
import {
    classifyCall, detectPageChange, isFailureResult, runBatch,
    type CallClass, type CallOutcome as BatchCallOutcome, type PageState,
} from "./batch";
import { askDecider, buildMessages, jsonModePayload, parseJsonReply, postLlm, readCompletion } from "./llm";
import { readFileSync, promises as fsPromises } from "fs";
import { untrusted } from "./untrusted";
import type { AgentApprovalBridge } from "./approvalTypes";
import { maskElementDescriptions, maskSensitiveText, prepareScreenshotForModel } from "./safety";
import { createApprovalGate, type PageSafety } from "./approvalGate";
import { createExecutor } from "./executor";
import {
    AgentTabClosedError, getAgentSurface as readAgentSurface, getAgentSurfaceInfo as readAgentSurfaceInfo, runInMainFrame,
    type ActiveSurface, type AgentTabBridge, type AgentTabInfo,
} from "./surface";
import { armPageActivity, pageActivity, waitForSettle, SETTLE_CAP_MS, SETTLE_QUIET_MS } from "./pageActivity";
import { scrollPollState } from "./settle";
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
const plannerPrompt =readFileSync(join(__dirname, "prompts/planner-prompt.md"), "utf-8");
const completionCheckPrompt = readFileSync(join(__dirname, "prompts/completion-check-prompt.md"), "utf-8");
const progressCheckPrompt = readFileSync(join(__dirname, "prompts/progress-check-prompt.md"), "utf-8");
const supervisorPrompt = readFileSync(join(__dirname, TARGETING_MODE === "labels" ? "prompts/supervisor-prompt.md" : "prompts/supervisor-prompt-grid.md"), "utf-8");
const supervisorInstruction = readFileSync(join(__dirname, "prompts/supervisor-instruction.md"), "utf-8").trim();
// Questions for the decision model (Jev): typed questions, not chat prompts.
const repetitionQuestion = JSON.parse(readFileSync(join(__dirname, "prompts/jev/repetition-question.json"), "utf-8"));
/** Below this, a "progressing" verdict from Jev still goes to the supervisor. */
const REPETITION_CHECK_MIN_CONFIDENCE = 0.7;
const simpleTaskQuestion = JSON.parse(readFileSync(join(__dirname, "prompts/jev/simple-task-question.json"), "utf-8"));
/** How sure the decider must be that a task is simple before the planner is skipped. */
const SKIP_PLANNER_MIN_CONFIDENCE = 0.8;
/** Yes/no questions for the planning decider (planner notepad / screenshot); goes with the planner (PLAN.md 2.4). */
const contextQuestions: Record<string, unknown> = JSON.parse(readFileSync(join(__dirname, "prompts/jev/context-questions.json"), "utf-8"));
/** Context blocks of an agent call. All are always sent when present (no decider withholding, PLAN.md 2.3). */
type ContextId = "conversation" | "open_tabs" | "scroll_position" | "older_actions";
/** Past actions sent with an agent call: the last RECENT_ACTIONS_ALWAYS_SHOWN, plus older ones up to MAX_PAST_ACTIONS_SHOWN. */
const RECENT_ACTIONS_ALWAYS_SHOWN = 5;
const MAX_PAST_ACTIONS_SHOWN = 20;

/** The planning decider's yes/no answer counts as "needed" from this probability (or when missing). */
const CONTEXT_MIN_PROBABILITY = 0.5;
/** True when the decider's yes/no answer for `key` is missing or at least CONTEXT_MIN_PROBABILITY. */
function deciderSaysNeeded(answers: any, key: string): boolean {
    const p = answers?.[key]?.noul;
    return typeof p !== "number" || p >= CONTEXT_MIN_PROBABILITY;
}

export type AgentTaskPlan = {
    complexity: string;
    tasks: string[];
};

export type AgentRunResumeState = {
    plan?: AgentTaskPlan;
    startTaskIndex?: number;
    /** The agent's notepad at the time the previous attempt failed. */
    notes?: string;
};

export class AgentRunError extends Error {
    readonly instruction: string;
    readonly plan: AgentTaskPlan;
    readonly resumeTaskIndex: number;
    readonly notes: string;

    constructor(message: string, options: {
        instruction: string;
        plan: AgentTaskPlan;
        resumeTaskIndex: number;
        notes: string;
        cause?: unknown;
    }) {
        super(message);
        this.name = "AgentRunError";
        this.instruction = options.instruction;
        this.plan = options.plan;
        this.resumeTaskIndex = options.resumeTaskIndex;
        this.notes = options.notes;
        if (options.cause !== undefined) {
            (this as Error & { cause?: unknown }).cause = options.cause;
        }
    }
}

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

export type AgentRuntimeOptions = {
    /** Sends an agent event to the UI; main tags it with the agent's conversation. */
    emit: (channel: string, payload?: unknown) => void;
    tabs: AgentTabBridge;
    /** Approval gate + user takeover (PLAN.md 1.2). Without it, gated actions are denied (fail closed). */
    approvals?: AgentApprovalBridge;
};

export type AgentRuntime = {
    run(instruction: string, resumeState?: AgentRunResumeState): Promise<string>;
    setStopped(stopped: boolean): void;
    setPaused(paused: boolean): void;
    isStopped(): boolean;
};

/**
 * Creates one agent. Each sidebar conversation gets its own, so several can run
 * at once — each in its own tab, with its own plan, actions, notepad and labels.
 */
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

    type PlannerReply = { complexity: string; tasks?: string[]; notes_edits?: unknown };

    /**
     * `includeNotes`: whether to send the notepad (the decider may judge it unneeded).
     * `leftOut`: context deliberately not sent, named so the planner doesn't assume it saw it.
     */
    async function planTask(userPrompt: string, screenshot: string | undefined, includeNotes: boolean, leftOut: string[]): Promise<PlannerReply | null> {
        throwIfStopped();
        pendingFetchAbortController = new AbortController();
        let response: Response;
        try {
            response = await postLlm("planner", jsonModePayload([
                { role: "system", content: plannerPrompt },
                {
                    role: "user",
                    // On a follow-up, the notepad says what's already done (including the
                    // previous plan's checklist), so the new plan covers only what's left.
                    content: `This is the user's request. "${userPrompt}"` + (includeNotes && agentNotes
                        ? `\n\nThe agent's notepad from earlier in this conversation (what was already done and found):\n${agentNotes}`
                        : "") + (leftOut.length > 0
                        ? `\n\n(Not attached, judged unnecessary for planning: ${leftOut.join("; ")}.)`
                        : ""),
                }
            ], screenshot), pendingFetchAbortController.signal);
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
            console.error(`Planner endpoint error ${response.status}:`, await response.text());
            return null;
        }
        try {
            return parseJsonReply(readCompletion(await response.json()).reply) as PlannerReply;
        } catch (e) {
            console.error("Failed to parse planner reply:", e);
            return null;
        }
    }

    /**
     * Cheap gate in front of the supervisor: asks the decision model (Jev, via the decider role)
     * whether the repeated actions look like a stuck loop or like progress (e.g. moves in a game).
     * Only a confident "progressing" skips the supervisor; anything else (stuck, escalate —
     * needs a screenshot or a smarter model —, low confidence, an error) hands over to it.
     */
    async function jevSeesStuckLoop(mainTask: string, currentTask: string, repeatedAction: PastAction): Promise<boolean> {
        try {
            const answers = await askDecider({
                task: mainTask,
                current_step: currentTask,
                repeated_action: `${repeatedAction.tool}: ${repeatedAction.explanation ?? ""}`,
                recent_actions: past_actions.slice(-10).map(a => `${a.tool}: ${a.explanation ?? ""}${a.result ? ` (${a.result})` : ""}`),
                agent_notepad: agentNotes.slice(-1000),
            }, { stuck: repetitionQuestion }, AbortSignal.timeout(5000));
            const answer = answers.stuck;
            console.log(`[Agent] repetition check: ${answer?.choice} (confidence ${answer?.confidence})`);
            return !(answer?.choice === "progressing" && typeof answer.confidence === "number" && answer.confidence >= REPETITION_CHECK_MIN_CONFIDENCE);
        } catch (error) {
            console.warn("[Agent] repetition check failed, falling back to supervisor:", error);
            return true;
        }
    }

    async function runSupervisor(mainTask: string, plan: AgentTaskPlan, currentTaskIndex: number, screenshot: string | undefined) {
        throwIfStopped();
        const currentTask = plan.tasks[currentTaskIndex] ?? "";
        const recentActions = past_actions.slice(-15);
        pendingFetchAbortController = new AbortController();
        let response: Response;
        try {
            response = await postLlm("supervisor", jsonModePayload([
                { role: "system", content: supervisorPrompt },
                {
                    role: "user",
                    content: [
                        `Main task: ${JSON.stringify(mainTask)}`,
                        `Current macro task index: ${currentTaskIndex}`,
                        `Current macro task: ${JSON.stringify(currentTask)}`,
                        `Full plan: ${JSON.stringify(plan.tasks)}`,
                        `Recent actions: ${JSON.stringify(recentActions)}`,
                        `Agent's notepad (its short-term memory):\n${agentNotes || "(empty)"}`,
                        supervisorInstruction
                    ].join("\n")
                }
            ], screenshot), pendingFetchAbortController.signal);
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
            console.error(`Supervisor endpoint error ${response.status}:`, errText);
            return null;
        }

        try {
            return parseJsonReply(readCompletion(await response.json()).reply) as { abnormal_repetition: boolean; refined_prompt?: string; notes_edits?: unknown };
        } catch (e) {
            console.error("Failed to parse supervisor reply:", e);
            return null;
        }
    }

    /**
     * Asked when a task runs out of step/time budget: is the agent still making real progress
     * (worth more budget) or genuinely stuck? Null if the check itself fails — the caller then
     * treats the agent as stuck, as it did before this check existed.
     */
    async function checkProgress(mainTask: string, plan: AgentTaskPlan, currentTaskIndex: number, screenshot: string | undefined): Promise<{ progressing: boolean; reason?: string } | null> {
        throwIfStopped();
        pendingFetchAbortController = new AbortController();
        let response: Response;
        try {
            response = await postLlm("supervisor", jsonModePayload([
                { role: "system", content: progressCheckPrompt },
                {
                    role: "user",
                    content: [
                        `Main task: ${JSON.stringify(mainTask)}`,
                        `Current macro task index: ${currentTaskIndex}`,
                        `Current macro task: ${JSON.stringify(plan.tasks[currentTaskIndex] ?? "")}`,
                        `Full plan: ${JSON.stringify(plan.tasks)}`,
                        `Recent actions: ${JSON.stringify(past_actions.slice(-15))}`,
                        `Agent's notepad:\n${agentNotes || "(empty)"}`,
                    ].join("\n"),
                },
            ], screenshot), pendingFetchAbortController.signal);
        } catch (error) {
            if (error instanceof Error && error.name === "AbortError") {
                if (agentStopped) throw new AgentStoppedError();
                if (agentPaused) throw new AgentPausedError();
            }
            console.error("Progress check failed:", error);
            return null;
        } finally {
            pendingFetchAbortController = null;
        }
        throwIfStopped();
        if (!response.ok) {
            console.error(`Progress check endpoint error ${response.status}:`, await response.text());
            return null;
        }
        try {
            const parsed = parseJsonReply(readCompletion(await response.json()).reply);
            return typeof parsed?.progressing === "boolean" ? parsed : null;
        } catch (e) {
            console.error("Failed to parse progress check reply:", e);
            return null;
        }
    }

    /**
     * Asks a checker model whether the final answer really covers the whole request
     * (as combined with the conversation). Null if the check itself fails — then the
     * answer is accepted rather than blocking the run.
     */
    async function checkCompletion(overallRequest: string, answer: string): Promise<{ complete: boolean; remaining?: string } | null> {
        throwIfStopped();
        pendingFetchAbortController = new AbortController();
        let response: Response;
        try {
            response = await postLlm("supervisor", jsonModePayload([
                { role: "system", content: completionCheckPrompt },
                {
                    role: "user",
                    content: [
                        `Overall request:\n${overallRequest}`,
                        `Agent's notepad:\n${agentNotes || "(empty)"}`,
                        `Recent actions: ${JSON.stringify(past_actions.slice(-12))}`,
                        `Final answer: ${JSON.stringify(answer)}`,
                    ].join("\n\n"),
                },
            ]), pendingFetchAbortController.signal);
        } catch (error) {
            if (error instanceof Error && error.name === "AbortError") {
                if (agentStopped) throw new AgentStoppedError();
                if (agentPaused) throw new AgentPausedError();
            }
            console.error("Completion check failed:", error);
            return null;
        } finally {
            pendingFetchAbortController = null;
        }
        throwIfStopped();
        if (!response.ok) {
            console.error(`Completion check endpoint error ${response.status}:`, await response.text());
            return null;
        }
        try {
            const parsed = parseJsonReply(readCompletion(await response.json()).reply);
            return typeof parsed?.complete === "boolean" ? parsed : null;
        } catch (e) {
            console.error("Failed to parse completion check reply:", e);
            return null;
        }
    }

    /**
     * First gate, in one decider request (Jev, via the decider role): is the task simple enough
     * to skip the planner, and if not, does the planner need the notepad and a screenshot?
     * Only a confident "simple" skips the planner; anything else (complex, low confidence, an
     * error) goes through it, which can still call it simple. A missing or failed answer counts
     * as the context being needed.
     */
    async function askPlanningDecider(userPrompt: string): Promise<{ simple: boolean; needsNotepad: boolean; needsScreenshot: boolean }> {
        throwIfStopped();
        try {
            const answers = await askDecider({
                task: userPrompt,
                agent_notepad: agentNotes.slice(-1500),
            }, {
                simple: simpleTaskQuestion,
                ...(agentNotes ? { planner_notepad: contextQuestions.planner_notepad } : {}),
                planner_screenshot: contextQuestions.planner_screenshot,
            }, AbortSignal.timeout(5000));
            const answer = answers.simple;
            const decision = {
                simple: answer?.choice === "simple" && typeof answer.confidence === "number" && answer.confidence >= SKIP_PLANNER_MIN_CONFIDENCE,
                needsNotepad: deciderSaysNeeded(answers, "planner_notepad"),
                needsScreenshot: deciderSaysNeeded(answers, "planner_screenshot"),
            };
            console.log(`[Agent] simple-task check: ${answer?.choice} (confidence ${answer?.confidence}); planner notepad p=${answers.planner_notepad?.noul ?? "-"}, screenshot p=${answers.planner_screenshot?.noul ?? "-"}`);
            return decision;
        } catch (error) {
            console.warn("[Agent] simple-task check failed, using the planner with full context:", error);
            return { simple: false, needsNotepad: true, needsScreenshot: true };
        }
    }

    async function buildTaskPlan(instruction: string): Promise<AgentTaskPlan> {
        const decision = await askPlanningDecider(instruction);
        if (decision.simple) {
            console.log("Decider is confident the task is simple; skipping the planner.");
            return { complexity: "simple", tasks: [instruction] };
        }

        const leftOut: string[] = [];
        if (agentNotes && !decision.needsNotepad) leftOut.push("the agent's notepad from earlier in this conversation");
        // Let the planner see what the agent's tab shows right now, if it needs to; planning still works without it.
        let screenshot: string | undefined;
        if (decision.needsScreenshot) {
            try {
                screenshot = (await takeScreenshot())?.base64 || undefined;
            } catch (e) {
                if (e instanceof AgentStoppedError || e instanceof AgentPausedError) throw e;
                console.warn("Planner screenshot failed; planning without it:", e);
            }
        } else {
            leftOut.push("a screenshot of the agent's current tab");
        }
        const plannerResult = await planTask(instruction, screenshot, decision.needsNotepad, leftOut);
        if (!plannerResult) {
            throw new Error("Planner failed to generate a plan.");
        }

        console.log("Planner result:", plannerResult);
        applyNotesEdits(plannerResult.notes_edits, "planner");

        if (plannerResult.complexity === "complex") {
            console.log("Planner determined the task is complex.");
            const tasks = plannerResult.tasks;
            if (!tasks || tasks.length === 0) {
                throw new Error("Planner marked task as complex but did not return any subtasks.");
            }

            return {
                complexity: plannerResult.complexity,
                tasks,
            };
        }

        return {
            complexity: plannerResult.complexity,
            tasks: [instruction],
        };
    }

    /**
     * The agent's notepad: short-term memory it writes and reads through the
     * write_notes / read_notes tools. It lasts for the whole run, across macro
     * tasks (which otherwise share no memory).
     */
    let agentNotes = "";
    /** Set by read_notes so the next agent call gets the whole notepad even when it's too long to inline. */
    let showFullNotesNextCall = false;
    /** Notes up to this size are sent with every agent call; past it, only the most recent part is (all of it after read_notes). */
    const NOTES_INLINE_LIMIT = 4000;
    const NOTES_MAX_LENGTH = 20000;

    function notesContext(): string {
        if (!agentNotes) {
            return "\n\nYour notepad (short-term memory): empty. Use write_notes to save anything you'll need later.";
        }
        const header = "\n\n=== YOUR NOTEPAD (short-term memory, written by you earlier in this task) ===\n";
        const footer = "\n=== END OF NOTEPAD ===";
        if (agentNotes.length <= NOTES_INLINE_LIMIT || showFullNotesNextCall) {
            return `${header}${agentNotes}${footer}`;
        }
        // Too long to send whole: show the most recent part of the log, cut at a line boundary.
        let tail = agentNotes.slice(-NOTES_INLINE_LIMIT);
        const firstBreak = tail.indexOf("\n");
        if (firstBreak !== -1 && firstBreak < tail.length - 1) tail = tail.slice(firstBreak + 1);
        const hidden = agentNotes.length - tail.length;
        return `${header}[${hidden} characters of older notes hidden — call read_notes to see everything, or tidy up with write_notes mode "replace"]\n${tail}${footer}`;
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
        agentNotes = notes;
        emit("agent:notes", agentNotes);
    }

    /** Applies a write_notes / read_notes command and returns the result shown to the model in past actions. */
    function applyNotesCommand(cmd: WriteNotesCommand | ReadNotesCommand): string {
        if (cmd.type === "agent:read_notes") {
            showFullNotesNextCall = true;
            return agentNotes ? `the full notepad (${agentNotes.length} chars) is included in the next step` : "notepad is empty";
        }
        const text = cmd.text;
        let next: string;
        if (cmd.mode === "edit") {
            // Overwrite one exact passage. It must match exactly once, so the agent
            // never changes a part of its notes it didn't mean to.
            const find = cmd.find ?? "";
            if (!find) return `failed: mode "edit" needs \`find\` (the exact text in your notepad to overwrite).`;
            const count = agentNotes.split(find).length - 1;
            if (count === 0) {
                return `failed: \`find\` text not found in your notepad. Copy it exactly from YOUR NOTEPAD${agentNotes.length > NOTES_INLINE_LIMIT ? " (older notes are hidden — read_notes shows them)" : ""}.`;
            }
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
            ? `edited; notepad is now ${agentNotes.length} chars`
            : `saved; notepad is now ${agentNotes.length} chars`;
    }

    const PLAN_HEADER = "PLAN (steps are ticked off as they're finished):";

    /**
     * Writes a new plan checklist into the notepad. A new plan covers everything still left
     * (the planner sees the old one), so it takes the place of any earlier PLAN: the earlier
     * unfinished steps are dropped and only its finished ones are kept, as a record of what's done.
     */
    function writePlanToNotes(tasks: string[]): void {
        const planText = `${PLAN_HEADER}\n${tasks.map((t, i) => `[ ] ${i + 1}. ${t}`).join("\n")}`;
        const kept: string[] = [];
        let insertAt = -1;
        let inPlan = false;
        for (const line of agentNotes.split("\n")) {
            if (line.trim().startsWith("PLAN (")) {
                if (insertAt === -1) insertAt = kept.length;
                inPlan = true;
                continue;
            }
            // Old checklist lines go, wherever they ended up; finished ones are kept as plain history.
            const step = line.match(/^\s*\[([ x\-])\]\s*\d+\.\s*(.*)$/i);
            if (inPlan && step) {
                if (step[1].toLowerCase() === "x") kept.push(`Done earlier: ${step[2]}`);
                continue;
            }
            if (inPlan && !line.trim()) continue;
            kept.push(line);
        }
        if (insertAt === -1) {
            applyNotesCommand({ type: "agent:write_notes", mode: "append", text: planText });
            return;
        }
        kept.splice(insertAt, 0, planText);
        applyNotesCommand({ type: "agent:write_notes", mode: "replace", text: kept.join("\n").trim() });
    }

    /**
     * Applies the `notes_edits` the planner or supervisor returned, so they can fix the agent's
     * notepad too (tick off steps, correct a wrong fact, drop a stale plan). Each edit is
     * { mode: "append" | "edit" | "replace", text, find? }; appended lines are tagged with who wrote them.
     */
    function applyNotesEdits(edits: unknown, source: "planner" | "supervisor"): void {
        if (!Array.isArray(edits)) return;
        for (const edit of edits) {
            if (!edit || typeof edit !== "object") continue;
            const { mode, text, find } = edit as { mode?: unknown; text?: unknown; find?: unknown };
            const safeMode = mode === "edit" || mode === "replace" ? mode : "append";
            const safeText = typeof text === "string" ? text : "";
            if (safeMode === "append" && !safeText.trim()) continue;
            const result = applyNotesCommand({
                type: "agent:write_notes",
                mode: safeMode,
                text: safeMode === "append" ? `(${source}) ${safeText}` : safeText,
                find: typeof find === "string" ? find : undefined,
            });
            console.log(`[Agent] ${source} notepad ${safeMode}: ${result}`);
        }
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
            ? `\nView: text. This step includes the screenshot you asked for (this time only).`
            : `\nView: text (text snapshot, no screenshot). Call view "screenshot_once" to see the page once, or view "screenshot_always" for a screenshot every step.`;
    }

    async function GetAction(userPrompt:string, imageurl:string, currentUrl?: string, openTabs?: AgentTabInfo[], elements?: LabeledElement[], scrollPosition?: ScrollPosition, overallRequest?: string, screenNote?: string, domText?: string){
        throwIfStopped();
        const formatActions = (from: number, to: number) => past_actions.slice(from, to).map(({ callId: _callId, ...a }, i) => `${from + i + 1}. ${JSON.stringify(a)}`).join("\n");
        const firstShownAction = Math.max(0, past_actions.length - MAX_PAST_ACTIONS_SHOWN);
        const firstRecentAction = Math.max(0, past_actions.length - RECENT_ACTIONS_ALWAYS_SHOWN);
        // Context blocks, sent whenever present.
        const optional: Partial<Record<ContextId, string>> = {};
        // A sub-task (or a supervisor's refined prompt) on its own loses the conversation it came from.
        if (overallRequest) optional.conversation = `\n\nOverall request this is part of (including the conversation so far):\n${overallRequest}\n`;
        if (openTabs && openTabs.length > 0) {
            // Titles are written by the pages, so they are untrusted too.
            optional.open_tabs = `\nOpen tabs:\n${untrusted(openTabs.map((t, i) => `  ${t.isAgentTab ? '[your tab] ' : ''}Tab ${i + 1}: ${t.title || 'Untitled'} — ${t.url}`).join('\n'), "tab titles")}`;
        }
        if (scrollPosition) optional.scroll_position = `\nScroll position: ${describeScrollPosition(scrollPosition)}`;
        if (firstRecentAction > firstShownAction) optional.older_actions = formatActions(firstShownAction, firstRecentAction);

        const screenContext = screenNote ? `\nNote: ${screenNote}` : "";
        const elementsContext = domText !== undefined
            ? `\nPage snapshot (what's on screen, top to bottom; [number] = interactive element with its label):\n${untrusted(domText, currentUrl)}`
            : elements
                ? `\nInteractive elements on screen (label, element):\n${untrusted(formatElementList(elements), currentUrl)}`
                : "";
        const block = (id: ContextId) => optional[id] ?? "";
        const actionsText = [block("older_actions"), formatActions(firstRecentAction, past_actions.length)].filter(Boolean).join("\n");
        const contextName = (id: ContextId) => id.replace(/_/g, " ");
        const attached = [
            imageurl && "screenshot",
            domText !== undefined ? "page snapshot" : elements && "elements",
            past_actions.length > 0 && "past actions",
            agentNotes && "notepad",
            pageTextNextCall && "page text",
            ...(Object.keys(optional) as ContextId[]).map(contextName),
        ].filter(Boolean);
        console.log(`context added: ${attached.join(", ") || "none"}`);
        pendingFetchAbortController = new AbortController();
        let response: Response;
        try {
            response = await postLlm("agent", {
                messages: buildMessages([
                    // The static prompt is cached (prompt caching); anything that changes per
                    // step must come after it, or every step pays for the full prompt.
                    { role: "system", content: agentPrompt, cache: true },
                    ...(past_actions.length > 0
                        ? [{ role: "system" as const, content: "Previous actions taken so far:\n" + actionsText }]
                        : []),
                    { role: "user", content: `User task: "${userPrompt}"${block("conversation")}${currentUrl ? `\nCurrent URL: ${currentUrl}` : ""}${modeContext(!!imageurl)}${screenContext}${block("scroll_position")}${block("open_tabs")}${elementsContext}${notesContext()}${pageTextNextCall}` }
                ], imageurl || undefined),
                tools: TOOL_REGISTRY.specs,
                // Every agent step must be a tool call. (JSON mode isn't used here: it made the model
                // write even the user-facing final_answer text as JSON.)
                tool_choice: "required",
                // Several calls in one reply run as a batch (PLAN.md 2.5, batch.ts).
                parallel_tool_calls: true,
            }, pendingFetchAbortController.signal);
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
            console.error(`Agent endpoint error ${response.status}:`, errText);
            throw new Error(`Agent action endpoint returned ${response.status}: ${errText}`);
        }
        const data = await response.json();
        const cachedTokens = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
        console.log(`[Agent] usage: prompt=${data.usage?.prompt_tokens ?? "?"} cached=${cachedTokens} completion=${data.usage?.completion_tokens ?? "?"}`);
        return { ...readCompletion(data), usage: data.usage ?? null };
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
    };

    // ---- Safety (PLAN.md 1.2): masking, sensitive-page detection, approval gate (approvalGate.ts) ----

    const gate = createApprovalGate({ approvals, emit, getSurface: getAgentSurface, throwIfStopped });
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

    /**
     * The supervisor and progress check judge from a screenshot, and in DOM mode the last step
     * usually had none, so take one now. They run rarely, so the cost is small.
     */
    async function screenshotForReview(existing: string | undefined): Promise<string | undefined> {
        if (existing) return existing;
        try {
            return (await takeScreenshot())?.base64 || undefined;
        } catch (e) {
            if (e instanceof AgentStoppedError || e instanceof AgentPausedError) throw e;
            console.warn("Screenshot for the supervisor failed; it will judge without one:", e);
            return undefined;
        }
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
            if (!webviewInfo.foreground && TARGETING_MODE === "labels" && labelSurface && labelSurface.w > 0) {
                console.warn("takeScreenshot: background tab produced no frame; continuing without a screenshot");
                return {
                    base64: "", w: 0, h: 0,
                    winW: Math.round(labelSurface.w), winH: Math.round(labelSurface.h),
                    elements,
                    note: "No screenshot this step (your tab is in the background). Work from the element list, the scroll position and your notes.",
                };
            }
            console.warn(`takeScreenshot: capturePage returned an empty image, retrying... (attempt ${attempt + 1}/${MAX_RETRIES})`);
        }

        if (!webviewInfo || !image) {
            console.error("takeScreenshot: could not capture a valid screenshot after retries");
            return null;
        }

        // In label mode, use the guest's own size rather than the <webview> element's
        // on-screen box, which a pinch-zoom CSS transform scales.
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

        return { base64: processedBase64, w, h, winW, winH, elements };
    }


    let past_actions: PastAction[] = [];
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

    /** What a meta tool did: its result for the model, what goes into its past-actions entry, and whether the sidebar shows it. */
    type MetaOutcome = { result: string; parameters: Record<string, unknown>; explanation: string; announce: boolean };

    /** One handler per meta command type (the registry's meta tools); the compiler checks none is missing. */
    const metaHandlers: { [T in MetaCommand["type"]]: (cmd: Extract<MetaCommand, { type: T }>) => Promise<MetaOutcome> } = {
        // The notes themselves aren't copied into past actions: the notepad is already in every call.
        "agent:write_notes": async cmd => ({
            parameters: { mode: cmd.mode, chars: cmd.text.length, ...(cmd.mode === "edit" ? { find: String(cmd.find ?? "").slice(0, 80) } : {}) },
            result: applyNotesCommand(cmd),
            explanation: "Updated my notes.",
            announce: true,
        }),
        "agent:read_notes": async cmd => ({ result: applyNotesCommand(cmd), parameters: {}, explanation: "Read my notes.", announce: true }),
        "agent:read_page": async cmd => ({
            result: await applyReadPage(cmd.maxWords, cmd.wholePage),
            parameters: {
                ...(cmd.maxWords !== undefined ? { max_words: cmd.maxWords } : {}),
                ...(cmd.wholePage ? { whole_page: true } : {}),
            },
            explanation: "Read the page's text.",
            announce: true,
        }),
        // One tool for how the next steps see the page (PLAN.md 2.5): takes effect from the next observation.
        "agent:view": async cmd => {
            const parameters = { mode: cmd.mode };
            if (cmd.mode === "screenshot_once") {
                if (observationMode === "visual") {
                    return { result: "you already get a screenshot every step (screenshot_always); use view \"text\" to go back to the text snapshot", parameters, explanation: "Asked to see the page.", announce: true };
                }
                screenshotNextCall = true;
                // The sidebar shows the one-off screenshot like a mode switch.
                emit("agent:mode", "screenshot");
                return { result: "your next step includes a screenshot (this time only)", parameters, explanation: "Asked to see the page.", announce: true };
            }
            if (cmd.mode === "screenshot_always") {
                setObservationMode("visual");
                return { result: "every step now has a labelled screenshot; use view \"text\" to go back once you don't need it", parameters, explanation: "Changed how I see the page.", announce: true };
            }
            screenshotNextCall = false;
            setObservationMode("dom");
            return { result: "steps now have a text snapshot of the page, no screenshot", parameters, explanation: "Changed how I see the page.", announce: true };
        },
        // The takeover shows its own lines in the sidebar.
        "agent:request_takeover": async cmd => ({
            result: await gate.requestTakeover(cmd.reason, "model"),
            parameters: { reason: cmd.reason },
            explanation: "Handed control to the user.",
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
     * Step budget per task, in model turns (PLAN.md 2.5): one agent call = one turn, however
     * many tool calls its reply carries. A turn interrupted by Pause before its reply arrived
     * doesn't count.
     */
    const MAX_TURNS_PER_TASK = 40;
    const MAX_TASK_DURATION_MS = 5 * 60 * 1000;
    /** Times the supervisor may grant a fresh step/time budget to a task it judges to be progressing. */
    const MAX_BUDGET_EXTENSIONS_PER_TASK = 2;
    const MAX_SUPERVISOR_INTERVENTIONS_PER_TASK = 3;
    /** Steps to let a refined prompt run before the repetition check may fire again. */
    const SUPERVISOR_COOLDOWN_STEPS = 4;
    /** Unusable model replies in a row (no tool call, bad JSON, unknown tool) before the run fails. */
    const MAX_CONSECUTIVE_MISTAKES = 3;
    /** How many times a final answer can be sent back as unfinished before it's accepted anyway. */
    const MAX_COMPLETION_REJECTIONS = 2;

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
        while (agentPaused && !agentStopped) {
            await new Promise(resolve => setTimeout(resolve, 200));
        }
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

    /** One entry per tool call (PLAN.md 2.5), in order. `callId` matches the model's tool call; it isn't shown to the model. */
    type PastAction = { tool: string; parameters: Record<string, unknown>; explanation: string; result?: string; callId?: string };

    /** Strips per-render state (checked/expanded/value/selected text/...) from an element's
     * description so the same physical element still matches itself across renders even as
     * it toggles, gets typed into, or shows a changing live count. */
    function stableElementKey(description: string): string {
        return description
            .replace(/\s*value="[^"]*"/g, "")
            .replace(/\s*selected="[^"]*"/g, "")
            .replace(/\s*\((?:checked|expanded|selected|disabled|editable)\)/g, "")
            .trim();
    }

    /** Same tool aimed at the same target (e.g. same element, or same click coordinates in
     * grid mode) counts as a repeat regardless of how the model phrases its explanation. */
    function actionTargetKey(action: PastAction): string | null {
        const params = action.parameters || {};
        // Labels are re-numbered every screenshot, so key label actions by the element itself.
        if (typeof params.element === "string") {
            return `${action.tool}:${stableElementKey(params.element)}`;
        }
        if (typeof params.x !== "undefined" && typeof params.y !== "undefined") {
            return `${action.tool}:${params.x}:${params.y}`;
        }
        return null;
    }

    // Generic words that show up in almost every explanation ("click the button on the page")
    // and would otherwise make unrelated actions look like repeats of each other.
    const REPETITION_STOPWORDS = new Set([
        "the", "a", "an", "to", "on", "in", "at", "of", "and", "or", "for", "with", "this",
        "that", "is", "it", "its", "im", "i", "will", "now", "then", "click", "clicking",
        "clicked", "button", "page", "field", "input", "element", "so", "as", "by", "from",
        "into", "up", "down",
    ]);
    // How far back to look for repetition — matches the window the supervisor itself sees.
    const REPETITION_WINDOW = 15;
    // Tighter window for same-target repeats, which are the noisiest signal.
    const TARGET_REPETITION_WINDOW = 8;

    function findRepetetion(currentAction: PastAction, past_actions: PastAction[]) {
        function getWords(text: string) {
            return ((text || "").toLowerCase().match(/\b\w+\b/g) || []).filter(w => !REPETITION_STOPWORDS.has(w));
        }
        const recent = past_actions.slice(-(REPETITION_WINDOW + 1)).filter(a => a !== currentAction);
        const currentKey = actionTargetKey(currentAction);
        if (currentKey !== null) {
            // A stable target identity is the reliable signal — trust it alone, since mixing
            // in text overlap would flag unrelated actions just for sharing common wording.
            // Only look at the last few actions: board games, grids and calendars legitimately
            // revisit the same target over a longer stretch while making real progress.
            return recent.slice(-TARGET_REPETITION_WINDOW).filter(action => actionTargetKey(action) === currentKey).length;
        }
        // No stable target available (type/keypress/navigate/wait/unlabeled scroll): fall back
        // to a stricter text-overlap check so generic phrasing alone doesn't count as a repeat.
        const currentWords = new Set(getWords(currentAction.explanation));
        if (currentWords.size === 0) return 0;
        let repeatCount = 0;
        for (const action of recent) {
            const actionWords = new Set(getWords(action.explanation));
            const commonWords = new Set([...currentWords].filter(word => actionWords.has(word)));
            const overlapRatio = commonWords.size / currentWords.size;
            if (commonWords.size >= 3 && overlapRatio >= 0.6) {
                repeatCount++;
            }
        }
        return repeatCount;
    }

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

    /** The past-actions entry of a call that wasn't run. */
    function notRunAction(c: TurnCall, reason: string): PastAction {
        const p = c.parsed;
        if (p.status === "mistake") return { tool: p.toolName ?? "(none)", parameters: {}, explanation: "Invalid step.", result: reason };
        const { note: _note, ...parameters } = p.args;
        const explanation = typeof p.args.explanation === "string" && p.args.explanation ? p.args.explanation : "No explanation provided.";
        return { tool: p.tool.name, parameters, explanation, result: reason };
    }

    /**
     * Runs one call of a batch (never an end call: the loop honours those). `record` gets the
     * call's past-actions entry; `isPageAction` marks page actions that ran (for the loop check).
     */
    async function runTurnCall(c: TurnCall, record: (action: PastAction, isPageAction: boolean) => void): Promise<BatchCallOutcome> {
        const p = c.parsed;
        if (p.status === "mistake") {
            record({ tool: p.toolName ?? "(none)", parameters: {}, explanation: "Invalid step.", result: p.message }, false);
            return { result: p.message, failed: true, pageChange: null };
        }
        const toolName = p.tool.name;
        const givenExplanation = typeof p.args.explanation === "string" ? p.args.explanation : "";

        // An inline `note` on an action goes straight into the notepad, so the agent can
        // record what it saw on this screen without spending a call on write_notes.
        // It's left out of past actions since the notepad already shows it.
        const { note: rawNote, ...actionArgs } = p.args;
        const inlineNote = typeof rawNote === "string" ? rawNote.trim() : "";
        let noteFailure: string | undefined;
        if (inlineNote && toolName !== "write_notes" && toolName !== "read_notes") {
            const noteResult = applyNotesCommand({ type: "agent:write_notes", text: inlineNote, mode: "append" });
            if (noteResult.startsWith("failed")) noteFailure = `note not saved: ${noteResult}`;
        }
        const withNoteFailure = (result: string | undefined) => [result, noteFailure].filter(Boolean).join("; ");

        if (p.status === "failed") {
            // A well-formed call that can't be carried out (its label isn't on screen): fed back
            // as its result; not counted as a mistake, but it stops the batch.
            console.warn(`[Agent] ${p.message}`);
            const result = withNoteFailure(p.message);
            record({ tool: toolName, parameters: actionArgs, explanation: givenExplanation || "No explanation provided.", result }, false);
            return { result, failed: true, pageChange: null };
        }
        const { call } = p;
        if (call.kind === "end") throw new Error("unreachable: end calls are honoured by the loop, not run in the batch");

        if (call.kind === "meta") {
            // Meta tools (notepad, read_page, how the next step sees the page, takeover) don't act
            // on the page, so they skip the approval gate and the settle wait.
            const outcome = await runMetaCommand(call.command);
            console.log(`[Agent] ${toolName}: ${outcome.result}`);
            const explanation = givenExplanation || outcome.explanation;
            const result = withNoteFailure(outcome.result);
            record({ tool: toolName, parameters: outcome.parameters, explanation, result }, false);
            if (outcome.announce) emit("agent:action", explanation);
            const failed = isFailureResult(outcome.result);
            // The user had the page to themselves: whatever comes next was planned for the old page.
            const pageChange = call.command.type === "agent:request_takeover" && !failed ? "the user had control of the page" : null;
            return { result, failed, pageChange };
        }
        return runActionCall(call.command, toolName, actionArgs, givenExplanation || "No explanation provided.", noteFailure, record);
    }

    /** Runs one page action (approval gate inside the executor), lets the page settle and measures whether it changed. */
    async function runActionCall(
        cmd: ActionCommand, toolName: string, actionArgs: Record<string, unknown>, explanation: string,
        noteFailure: string | undefined, record: (action: PastAction, isPageAction: boolean) => void,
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
            explanation,
            ...(resultText ? { result: resultText } : {}),
        }, executed.ran);
        if (!executed.ran) {
            // Held back by the approval gate, or denied by the user: nothing happened on the page.
            return { result: actionResult ?? "not run", failed: true, pageChange: null };
        }
        emit("agent:action", explanation);

        // Let the page settle before the next call (or the next observation), then see whether
        // it changed enough that the rest of the batch was planned against a stale page.
        await waitForPageToSettle(actionEndedAt);
        const pageChange = detectPageChange(before, await readPageState());
        if (pageChange) console.log(`[Agent] ${toolName}: ${pageChange}`);
        return { result: resultText || "done", failed: isFailureResult(actionResult), pageChange };
    }

    async function runAgentWithInstruction(instruction: string, resumeState: AgentRunResumeState = {}): Promise<string> {
        if (agentRunning) {
            throw new Error("Agent is already running. Stop the current run before starting a new one.");
        }
        agentRunning = true;
        lastOwnTabId = undefined;
        gate.resetForRun();
        throwIfStopped();
        let finalAnswer = "";
        let currentTaskIndex = 0;
        let plan: AgentTaskPlan | undefined;
        let startTaskIndex = 0;

        setAgentNotes(resumeState.notes ?? "");
        showFullNotesNextCall = false;
        pageTextNextCall = "";
        setObservationMode(DEFAULT_OBSERVATION_MODE);
        screenshotNextCall = false;

        try {
            agentStopped = false;
            agentPaused = false;
            // Pause may be toggled while planning. Wait until resumed before continuing.
            while (true) {
                try {
                    if (resumeState.plan) {
                        plan = resumeState.plan;
                    } else {
                        plan = await buildTaskPlan(instruction);
                        // The plan lives in the notepad as a checklist, so it survives Stop and
                        // follow-ups: the next run (and the planner) can see what's still open.
                        if (plan.tasks.length > 1) {
                            writePlanToNotes(plan.tasks);
                        }
                    }
                    break;
                } catch (error) {
                    if (error instanceof AgentPausedError) {
                        if (await waitIfPaused()) {
                            return finalAnswer;
                        }
                        continue;
                    }
                    throw error;
                }
            }

            const tasks = plan.tasks;
            const requestedStartIndex = resumeState.startTaskIndex ?? 0;
            startTaskIndex = Math.min(Math.max(requestedStartIndex, 0), tasks.length - 1);
            currentTaskIndex = startTaskIndex;

            if (startTaskIndex > 0) {
                console.log(`Resuming agent from macro task ${startTaskIndex + 1}/${tasks.length}.`);
            }

            for (let taskIndex = startTaskIndex; taskIndex < tasks.length; taskIndex += 1) {
                currentTaskIndex = taskIndex;
                let currentTask = tasks[taskIndex];
        
                past_actions = [];
                executor.resetCursor();
                let overridePrompt: string | null = null;
                /** Model turns finished on this task (see MAX_TURNS_PER_TASK). */
                let turnCount = 0;
                let supervisorInterventions = 0;
                let completionRejections = 0;
                // Steps left before the repetition check may call the supervisor again. Set
                // after an intervention so the refined prompt gets a real chance to work
                // instead of being re-judged (and re-triggering) on the very next step.
                let supervisorCooldown = 0;
                let taskStartTime = Date.now();
                let budgetExtensions = 0;
                let lastScreenshot: string | undefined;
                let consecutiveMistakes = 0;

                while (true) {
                    try {
                        // Check stop flag
                        if (agentStopped) break;

                        // Wait if paused (returns true if stopped while paused)
                        if (await waitIfPaused()) break;

                        if (turnCount >= MAX_TURNS_PER_TASK || Date.now() - taskStartTime > MAX_TASK_DURATION_MS) {
                            console.error(`Agent exceeded step/time budget for task: "${currentTask}"`);
                            // Before giving up, ask the supervisor whether the agent is still progressing.
                            const progress = budgetExtensions < MAX_BUDGET_EXTENSIONS_PER_TASK
                                ? await checkProgress(instruction, plan, currentTaskIndex, await screenshotForReview(lastScreenshot))
                                : null;
                            if (progress?.progressing) {
                                budgetExtensions++;
                                console.log(`Supervisor says the agent is progressing; extending budget (${budgetExtensions}/${MAX_BUDGET_EXTENSIONS_PER_TASK}): ${progress.reason ?? ""}`);
                                turnCount = 0;
                                taskStartTime = Date.now();
                            } else {
                                const why = progress?.reason ? ` ${progress.reason}` : "";
                                emit("agent:warn", `Agent stopped after too many steps because it doesn't seem to be making progress.${why} Task: "${currentTask}"`);
                                return finalAnswer;
                            }
                        }

                        let promptToUse = overridePrompt || currentTask;

                        throwIfStopped();

                        // DOM mode sends a text snapshot; a screenshot only in visual mode or when the agent asked for one.
                        const wantsImage = TARGETING_MODE !== "labels" || observationMode === "visual" || screenshotNextCall;
                        const observe = wantsImage ? takeScreenshot : takeDomSnapshot;
                        let screenshotResult = await observe();
                        if (!screenshotResult) {
                            // Give the webview one more chance — wait an extra second and retry once.
                            console.warn("Failed to observe the page, waiting 2s before one final retry...");
                            await sleepInterruptible(2000, 100);
                            screenshotResult = await observe();
                        }
                        if (!screenshotResult) {
                            console.error("Failed to observe the page after all retries. Aborting agent loop.");
                            throw new Error("Failed to observe the page after all retries.");
                        }
                        const { base64: screenshot, w: ssW, h: ssH, winW, winH, elements, note: screenNote, domText } = screenshotResult;
                        lastScreenshot = screenshot || undefined;

                        throwIfStopped();

                        const activeSurface = await getAgentSurface();
                        const currentUrl = activeSurface?.kind === "webview"
                            ? activeSurface.wc.getURL()
                            : undefined;
                        const openTabs = await tabs.listTabs().catch(() => [] as AgentTabInfo[]);
                        trackOwnTab(openTabs);
                        const scrollPosition = activeSurface?.kind === "webview" ? await getScrollPosition(activeSurface.wc) : undefined;
                        // Watch the page from the observation on, so the batch's page-change check
                        // (batch.ts) compares against a page whose backlog of changes was already counted.
                        if (activeSurface?.kind === "webview" && !activeSurface.wc.isDestroyed()) armPageActivity(activeSurface.wc);
                        const response = await GetAction(promptToUse, screenshot, currentUrl, openTabs, TARGETING_MODE === "labels" ? elements : undefined, scrollPosition, promptToUse !== instruction ? instruction : undefined, screenNote, domText);
                        showFullNotesNextCall = false;
                        pageTextNextCall = "";
                        screenshotNextCall = false;
                        throwIfStopped();
                        if (!response) {
                            throw new Error("Agent action endpoint returned no response.");
                        }
                        turnCount++;

                        // All of the reply's tool calls, in order (PLAN.md 2.5), each read against
                        // this turn's observation. No call at all is a model mistake like a bad one.
                        const ctx = { elements, winW, winH, ssW, ssH };
                        const turnCalls: TurnCall[] = response.toolCalls.length > 0
                            ? response.toolCalls.map(raw => ({ id: raw.id, parsed: TOOL_REGISTRY.parseCall(raw, response.reply, ctx) }))
                            : [{ id: "call_0", parsed: TOOL_REGISTRY.parseCall(null, response.reply, ctx) }];
                        console.log(`Agent selected ${turnCalls.length === 1 ? "tool" : `${turnCalls.length} tools`}:`, response.toolCalls.map(c => `${c.name} ${c.arguments}`).join(" | ") || "(none)");

                        // Model mistakes (no tool call, malformed or invalid arguments, unknown tool, bad
                        // coordinates) are fed back as results so it can correct itself (PLAN.md 2.7, 3.3).
                        // Only a run of turns that start with one ends the run.
                        const first = turnCalls[0].parsed;
                        if (first.status === "mistake") {
                            consecutiveMistakes++;
                            console.warn(`[Agent] Bad reply ${consecutiveMistakes}/${MAX_CONSECUTIVE_MISTAKES}: ${first.message}`);
                            if (consecutiveMistakes >= MAX_CONSECUTIVE_MISTAKES) {
                                throw new Error(`The agent model sent ${consecutiveMistakes} unusable replies in a row (last: ${first.message})`);
                            }
                        } else {
                            consecutiveMistakes = 0;
                        }

                        // Run the calls under the batch rules (batch.ts): stop after a failure or a page
                        // change; every action passes the approval gate on its own (executor).
                        // One past-actions entry per call, in order, recorded as each call finishes (so a
                        // Pause mid-batch keeps them): what ran with its result, and what wasn't run with
                        // the reason, so the model sees what happened. The call id is kept for the native
                        // transcript (PLAN.md 2.1).
                        const recorded = new Map<number, PastAction>();
                        let lastPageAction: PastAction | undefined;
                        const batch = await runBatch(turnCalls, {
                            classify: classifyTurnCall,
                            name: c => turnCallToolName(c) ?? "an invalid call",
                            run: (c, index) => runTurnCall(c, (action, isPageAction) => {
                                recorded.set(index, action);
                                if (isPageAction) lastPageAction = action;
                            }),
                            onEntry: entry => {
                                if (entry.status === "end") return;
                                const action = recorded.get(entry.index) ?? notRunAction(entry.call, entry.result);
                                action.callId = entry.call.id; // The same object: the loop check looks for it by identity.
                                past_actions.push(action);
                            },
                        });
                        throwIfStopped();
                        if (batch.failed || batch.pageChange) {
                            const skipped = batch.entries.filter(e => e.status === "not_run").length;
                            if (skipped > 0) console.log(`[Agent] Batch stopped (${batch.pageChange ?? "a call failed"}); ${skipped} call(s) not run.`);
                        }

                        if (batch.end) {
                            const endCall = batch.end.call.parsed;
                            if (endCall.status !== "ok" || endCall.call.kind !== "end") throw new Error("unreachable: the batch's end call is a valid end tool");
                            const cmd = endCall.call.command;
                            if (cmd.type === "agent:final_answer") {
                                console.log("Agent final answer:", cmd.text);
                                const answer = humanizeFinalAnswer(cmd.text || "");
                                const isLastTask = taskIndex === tasks.length - 1;

                                // Before finishing the whole run, check the answer covers the whole
                                // request — not just the latest message or the current step.
                                if (isLastTask && completionRejections < MAX_COMPLETION_REJECTIONS) {
                                    const check = await checkCompletion(instruction, answer);
                                    if (check && !check.complete) {
                                        completionRejections++;
                                        const remaining = check.remaining?.trim() || "part of the request";
                                        console.log(`[Agent] Final answer rejected (${completionRejections}/${MAX_COMPLETION_REJECTIONS}); remaining: ${remaining}`);
                                        applyNotesCommand({ type: "agent:write_notes", mode: "append", text: `NOT DONE YET — still to do: ${remaining}` });
                                        past_actions.push({
                                            tool: "final_answer",
                                            parameters: {},
                                            explanation: "Tried to finish.",
                                            result: `rejected: the request isn't fully done. Still to do: ${remaining}. Continue with that, then give the final answer.`,
                                            callId: batch.end.call.id,
                                        });
                                        emit("agent:action", `Not finished yet — still to do: ${remaining}`);
                                        // The rest may belong to the whole request rather than this step.
                                        if (tasks.length > 1) overridePrompt = `Finish the overall request. Still to do: ${remaining}`;
                                        continue;
                                    }
                                }

                                finalAnswer = answer;
                                // Tick the step off in the notepad's plan checklist.
                                if (tasks.length > 1) {
                                    const box = `[ ] ${taskIndex + 1}. `;
                                    const done = `Step ${taskIndex + 1} done: ${answer.replace(/\s+/g, " ").slice(0, 160)}`;
                                    // Only in this run's plan, the last PLAN block (an earlier request may have left its own).
                                    const planStart = agentNotes.lastIndexOf("PLAN (");
                                    const boxAt = planStart === -1 ? -1 : agentNotes.indexOf(box, planStart);
                                    if (boxAt !== -1) {
                                        setAgentNotes(`${agentNotes.slice(0, boxAt)}[x] ${taskIndex + 1}. ${agentNotes.slice(boxAt + box.length)}\n${done}`);
                                    } else {
                                        applyNotesCommand({ type: "agent:write_notes", mode: "append", text: done });
                                    }
                                }
                                if (isLastTask) {
                                    return finalAnswer; // If this is the last task, we can finish immediately without waiting for the next loop iteration.
                                }
                                break; // Otherwise, break to move on to the next task (if any).
                            }
                            console.log("Agent warning:", cmd.message);
                            emit("agent:warn", cmd.message || "Agent returned a warning.");
                            return finalAnswer;
                        }

                        // Loop check, once per turn, on the last page action that ran (meta tools and
                        // skipped calls don't count). The page has already settled after it.
                        if (!lastPageAction) continue;
                        const pushedAction: PastAction = lastPageAction;
                        if (supervisorCooldown > 0) {
                            // Give the last intervention's refined prompt a real run before
                            // judging repetition again — otherwise reverting to currentTask
                            // (which may be what pointed the agent at the stuck element in the
                            // first place) re-triggers the supervisor on the very next step.
                            supervisorCooldown--;
                            if (supervisorCooldown === 0) overridePrompt = null;
                        } else {
                            overridePrompt = null; // Clear it so it only applies while the cooldown lasts.
                            let repetitionCount = findRepetetion(pushedAction, past_actions);
                            if (repetitionCount > 2) {
                                throwIfStopped();
                                console.log("______________________________")
                                console.log(`Agent has executed the same action ${repetitionCount} times:`, pushedAction.parameters);
                                if (!(await jevSeesStuckLoop(instruction, currentTask, pushedAction))) {
                                    throwIfStopped();
                                    console.log("Repetition judged to be progress; skipping supervisor.");
                                    continue;
                                }
                                throwIfStopped();
                                const supervisorResponse = await runSupervisor(instruction, plan, currentTaskIndex, await screenshotForReview(screenshot || undefined));
                                applyNotesEdits(supervisorResponse?.notes_edits, "supervisor");
                                if (supervisorResponse?.abnormal_repetition) {
                                    console.log("Supervisor detected abnormal repetition.");
                                    supervisorInterventions++;
                                    emit("agent:supervisor", {
                                        count: supervisorInterventions,
                                        limit: MAX_SUPERVISOR_INTERVENTIONS_PER_TASK,
                                        task: currentTask,
                                        refinedPrompt: supervisorResponse.refined_prompt ?? null,
                                    });
                                    if (supervisorInterventions > MAX_SUPERVISOR_INTERVENTIONS_PER_TASK) {
                                        console.error(`Agent stuck: supervisor intervened ${supervisorInterventions} times without resolving repetition on task: "${currentTask}"`);
                                        emit("agent:warn", `Agent appears stuck and could not complete task: "${currentTask}"`);
                                        return finalAnswer;
                                    }
                                    supervisorCooldown = SUPERVISOR_COOLDOWN_STEPS;
                                    if (supervisorResponse.refined_prompt) {
                                        console.log("Supervisor provided a refined prompt: ", supervisorResponse.refined_prompt);
                                        overridePrompt = supervisorResponse.refined_prompt;
                                    }
                                }
                            }
                        }
                    } catch (error) {
                        if (error instanceof AgentPausedError) {
                            if (await waitIfPaused()) break;
                            continue;
                        }
                        throw error;
                    }
                }
            }
            return finalAnswer;
        } catch (error) {
            if (error instanceof AgentStoppedError) {
                console.log("[Agent] Stopped by user.");
                return finalAnswer;
            }
            if (error instanceof AgentPausedError) {
                // If pause escaped this frame, block until resumed/stopped and then return current state.
                await waitIfPaused();
                return finalAnswer;
            }
            if (error instanceof AgentRunError || error instanceof AgentTabClosedError) {
                throw error;
            }

            const message = error instanceof Error ? error.message : String(error ?? "Unknown agent error");
            throw new AgentRunError(message, {
                instruction,
                plan: plan ?? resumeState.plan ?? { complexity: "unknown", tasks: [instruction] },
                resumeTaskIndex: currentTaskIndex,
                notes: agentNotes,
                cause: error,
            });
        } finally {
            agentStopped = false;
            agentPaused = false;
            agentRunning = false;
        }
    }

    return {
        run: runAgentWithInstruction,
        setStopped: setAgentStopped,
        setPaused: setAgentPaused,
        isStopped: isAgentStopped,
    };
}
