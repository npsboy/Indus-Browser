/**
 * Benchmark ("eval") mode. Only active when the INDUS_EVAL environment variable names a
 * run-config JSON written by eval/run.js; otherwise nothing here runs.
 *
 * In eval mode the app starts with its own profile (userData) and, once the UI has loaded,
 * runs each task from the config through the REAL agent path (main.ts runAgent), one after
 * the other: fresh session id, extra tabs closed, page storage cleared, the local test site's
 * state reset, agent tab navigated to the task's start URL. It records per task: success
 * (code-checked), model turns, tokens, cost, wall time, errors and main-thread event-loop
 * delay, writes the results JSON after every task, and quits when done.
 *
 * Hooks it relies on (keep them working when refactoring):
 * - onLlmUsage (agent/llm.ts): role + OpenRouter `usage` of every non-streaming postLlm call.
 *   Model turns = number of `agent` role calls.
 * - Agent events reach the main window as webContents.send(channel, sessionId, payload);
 *   `agent:done` carries the final answer and `agent:warn` warnings. Tapped below.
 * - The renderer's window.__agentTabs bridge (via deps.callAgentTabs) and the
 *   `agent:close-active-tab` IPC event.
 */

import { AGENT_HOOKS_EXPR } from "./agent/hooksKey";
import { app, session, webContents } from "electron";
import { createHash } from "crypto";
import { promises as fsp, readFileSync } from "fs";
import path from "path";
import { monitorEventLoopDelay, type IntervalHistogram } from "perf_hooks";
import { onLlmUsage, type LlmUsageEvent } from "./agent/llm";
import type { AgentRunRequest } from "./agent/session";
import type { AgentTabInfo, AgentTabSurface } from "./agent/agent";
import { getMainWindow } from "./windows";

type EvalCheck = {
    type: "answer" | "url" | "pageText" | "server";
    /** answer/url/pageText: every string must appear (case-insensitive, whitespace collapsed). */
    contains?: string | string[];
    /** answer/url/pageText: a case-insensitive regular expression. */
    matches?: string;
    /** url/pageText: "agent" (default) = the agent's tab, "any" = any open tab. */
    tab?: "agent" | "any";
    /** server: records the local test site stored under this name. */
    collection?: string;
    /** server: fields a record must have; "/regex/" strings are regexes, others compare case-insensitively. */
    where?: Record<string, unknown>;
    minCount?: number;
    maxCount?: number;
    /** Inverts the check. */
    not?: boolean;
};

type EvalTask = {
    id: string;
    task: string;
    startUrl: string;
    timeoutSec?: number;
    checks: EvalCheck[];
};

type EvalConfig = {
    tasks: EvalTask[];
    /** Base URL of the local test-site server (for /api/reset and /api/state). */
    siteUrl: string;
    outPath: string;
    userDataDir?: string;
    maxCostUsd: number;
    defaultTimeoutSec: number;
    label?: string;
};

export type EvalDeps = {
    runAgent(request: AgentRunRequest): Promise<void>;
    stopAgent(sessionId: string): void;
    callAgentTabs<T>(method: string, ...args: unknown[]): Promise<T | null>;
    /** The partition agent pages browse in (cleared between tasks). */
    partition: string;
};

/**
 * Approximate fallback prices (USD per million tokens) used ONLY when OpenRouter's response has
 * no `usage.cost`. Deliberately on the high side (Sonnet-class) so the budget guard errs safe.
 */
const FALLBACK_PRICE_PER_M = { prompt: 3, cached: 0.3, completion: 15 };

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

let config: EvalConfig | null = null;

function loadConfig(): EvalConfig | null {
    const configPath = process.env.INDUS_EVAL;
    if (!configPath) return null;
    if (!config) config = JSON.parse(readFileSync(configPath, "utf-8")) as EvalConfig;
    return config;
}

export function isEvalMode(): boolean {
    return !!process.env.INDUS_EVAL;
}

/** Call before app is ready: gives the benchmark its own profile, away from the user's. */
export function prepareEvalMode() {
    const cfg = loadConfig();
    if (!cfg) return;
    if (cfg.userDataDir) app.setPath("userData", cfg.userDataDir);
    console.log(`[EVAL] eval mode: ${cfg.tasks.length} task(s), userData=${app.getPath("userData")}`);
}

function ms(ns: number) {
    return Number.isFinite(ns) ? +(ns / 1e6).toFixed(2) : null;
}

function loopStats(h: IntervalHistogram) {
    return { p50Ms: ms(h.percentile(50)), p99Ms: ms(h.percentile(99)), maxMs: ms(h.max), meanMs: ms(h.mean) };
}

function norm(text: string) {
    return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function textMatches(text: string, check: EvalCheck): { pass: boolean; detail: string } {
    const wanted = check.contains === undefined ? [] : Array.isArray(check.contains) ? check.contains : [check.contains];
    const missing = wanted.filter(w => !norm(text).includes(norm(w)));
    let regexOk = true;
    if (check.matches) regexOk = new RegExp(check.matches, "i").test(text);
    const pass = missing.length === 0 && regexOk;
    const detail = pass ? "ok" : [missing.length ? `missing ${JSON.stringify(missing)}` : "", !regexOk ? `no match for /${check.matches}/i` : ""].filter(Boolean).join("; ");
    return { pass, detail };
}

function fieldMatches(actual: unknown, expected: unknown): boolean {
    if (typeof expected === "number") return Number(actual) === expected;
    if (typeof expected === "boolean") return actual === expected || String(actual) === String(expected);
    if (typeof expected === "string") {
        const re = /^\/(.*)\/([a-z]*)$/s.exec(expected);
        if (re) return new RegExp(re[1], re[2] || "i").test(String(actual ?? ""));
        return norm(String(actual ?? "")) === norm(expected);
    }
    return JSON.stringify(actual) === JSON.stringify(expected);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([promise, new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), timeoutMs); })]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function guestWebContents(): Electron.WebContents[] {
    const shell = getMainWindow()?.webContents;
    return webContents.getAllWebContents().filter(wc => wc.getType() === "webview" && !wc.isDestroyed() && (!shell || wc.hostWebContents === shell) && !wc.getURL().startsWith("devtools://"));
}

async function pageText(wc: Electron.WebContents): Promise<string> {
    if (wc.isDestroyed()) return "";
    const text = await withTimeout(
        wc.mainFrame.executeJavaScript("document.body ? document.body.innerText : ''").catch(() => ""),
        3000, "");
    return typeof text === "string" ? text : "";
}

export function startEvalMode(deps: EvalDeps) {
    const cfg = loadConfig();
    if (!cfg) return;
    runEval(cfg, deps).then(
        () => app.exit(0),
        (error) => {
            console.error("[EVAL] eval mode failed:", error);
            app.exit(1);
        });
}

async function runEval(cfg: EvalConfig, deps: EvalDeps) {
    const win = getMainWindow();
    if (!win) throw new Error("no main window");

    // Wait until the UI (Vite dev server renderer) has loaded and exposes the agent-tab bridge.
    const readyBy = Date.now() + 60_000;
    while (true) {
        const ready = await win.webContents.executeJavaScript("!!window.__agentTabs").catch(() => false);
        if (ready) break;
        if (Date.now() > readyBy) throw new Error("renderer never exposed window.__agentTabs (is the Vite dev server on :5173 up?)");
        await sleep(500);
    }
    // Let the first tab settle.
    await sleep(1500);

    // Tap agent events sent to the UI: final answers and warnings.
    type Tap = (channel: string, sessionId: unknown, payload: unknown) => void;
    let tap: Tap | null = null;
    const shell = win.webContents;
    const originalSend = shell.send.bind(shell);
    shell.send = (channel: string, ...args: any[]) => {
        try { tap?.(channel, args[0], args[1]); } catch { /* ignore */ }
        return originalSend(channel, ...args);
    };

    // Usage of the task in progress.
    let current: TaskUsage | null = null;
    let runCost = 0;
    let abortForBudget: (() => void) | null = null;
    const offUsage = onLlmUsage((event: LlmUsageEvent) => {
        if (!current) return;
        addUsage(current, event);
        const cost = current.costUsd;
        if (runCost + cost >= cfg.maxCostUsd) abortForBudget?.();
        if (event.role === "agent" || event.role === "agent_strong") current.onAgentTurn();
    });

    const runLoop = monitorEventLoopDelay({ resolution: 10 });
    runLoop.enable();
    const taskLoop = monitorEventLoopDelay({ resolution: 10 });

    const startedAt = new Date().toISOString();
    const results: any[] = [];
    let budgetHit = false;

    const write = async (partial: boolean) => {
        const out = {
            version: 1,
            label: cfg.label ?? "",
            startedAt,
            finishedAt: partial ? null : new Date().toISOString(),
            partial,
            maxCostUsd: cfg.maxCostUsd,
            budgetHit,
            eventLoop: loopStats(runLoop),
            tasks: results,
        };
        await fsp.mkdir(path.dirname(cfg.outPath), { recursive: true });
        await fsp.writeFile(cfg.outPath, JSON.stringify(out, null, 2));
    };

    // Live view (eval/live.html, served by the test-site server at /_live). Fire and forget.
    const live = (event: Record<string, unknown>) => {
        fetch(`${cfg.siteUrl}/_live/event`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(event) }).catch(() => {});
    };
    live({ type: "run", label: cfg.label ?? "", total: cfg.tasks.length });

    for (const [index, task] of cfg.tasks.entries()) {
        if (budgetHit) {
            results.push({ id: task.id, success: false, skipped: "budget", error: "skipped: run budget reached" });
            continue;
        }
        console.log(`[EVAL] (${index + 1}/${cfg.tasks.length}) ${task.id}: starting`);
        live({ type: "task", index: index + 1, total: cfg.tasks.length, id: task.id, title: (task as any).title ?? "", task: task.task });
        const sessionId = `eval-${task.id}-${Date.now().toString(36)}`;
        const warnings: string[] = [];
        /** Approval-gate prompts and takeovers in this task (auto-answered in eval mode). */
        const approvals: { kind: string; summary?: string; reasons?: string[]; alwaysOn?: boolean }[] = [];
        let answer: string | null = null;
        let doneResolve: () => void = () => {};
        const done = new Promise<void>(resolve => { doneResolve = resolve; });
        tap = (channel, sid, payload) => {
            if (sid !== sessionId) return;
            if (channel === "agent:done") { answer = typeof payload === "string" ? payload : ""; if (answer) live({ type: "answer", text: answer }); doneResolve(); }
            else if (channel === "agent:warn" && typeof payload === "string") { warnings.push(payload); live({ type: "warn", text: payload }); }
            else if (channel === "agent:action" && typeof payload === "string") live({ type: "action", text: payload });
            else if (channel === "agent:approval-request" && payload && typeof payload === "object") {
                const r = payload as any;
                approvals.push({ kind: String(r.kind), summary: r.summary ?? r.reason, reasons: r.reasons, alwaysOn: r.alwaysOn });
                live({ type: "approval", kind: String(r.kind), summary: r.summary ?? r.reason });
            }
        };

        let error: string | null = null;
        let setupError: string | null = null;
        let pageEnv: { visibility: string | null; canCapture: boolean; hooksPresent?: boolean } | null = null;
        try {
            await resetForTask(cfg, deps, sessionId, task.startUrl);
            pageEnv = await probePage(deps, sessionId);
            if (pageEnv.visibility !== "visible" || !pageEnv.canCapture) {
                console.log(`[EVAL]     warning: start page visibility=${pageEnv.visibility} canCapture=${pageEnv.canCapture} (locked screen / occlusion?)`);
            }
        } catch (e: any) {
            setupError = `setup failed: ${e?.message ?? e}`;
        }

        const usage = newTaskUsage();
        const trace: { turn: number; url: string; hash: string; changed: boolean | null }[] = [];
        let lastHash: string | null = null;
        usage.onAgentTurn = () => {
            // Page state each time the agent model answered (2.8: does the text+URL hash change between turns?).
            const turn = (usage.calls.agent ?? 0) + (usage.calls.agent_strong ?? 0); // Loop escalation turns (2.8) count as turns too.
            void (async () => {
                const surface = await deps.callAgentTabs<AgentTabSurface>("surface", sessionId);
                const wc = surface?.mode === "webview" && surface.wcId ? webContents.fromId(surface.wcId) : undefined;
                if (!wc || wc.isDestroyed()) return;
                const url = wc.getURL();
                const hash = createHash("sha1").update(url + "\n" + await pageText(wc)).digest("hex").slice(0, 12);
                trace.push({ turn, url, hash, changed: lastHash === null ? null : hash !== lastHash });
                lastHash = hash;
            })().catch(() => {});
        };

        taskLoop.reset();
        taskLoop.enable();
        const t0 = Date.now();
        let timedOut = false;
        let budgetAbort = false;
        if (!setupError) {
            current = usage;
            const timeoutMs = (task.timeoutSec ?? cfg.defaultTimeoutSec) * 1000;
            const run = deps.runAgent({ sessionId, text: task.task });
            const outcome = await new Promise<"done" | "error" | "timeout" | "budget">((resolve) => {
                const timer = setTimeout(() => resolve("timeout"), timeoutMs);
                abortForBudget = () => resolve("budget");
                run.then(() => resolve("done"), (e) => { error = e instanceof Error ? e.message : String(e); resolve("error"); })
                    .finally(() => clearTimeout(timer));
            });
            abortForBudget = null;
            if (outcome === "timeout" || outcome === "budget") {
                timedOut = outcome === "timeout";
                budgetAbort = outcome === "budget";
                if (budgetAbort) budgetHit = true;
                error = timedOut ? `timeout after ${timeoutMs / 1000}s` : "stopped: run budget reached";
                deps.stopAgent(sessionId);
                await withTimeout(run.catch(() => {}), 20_000, undefined);
            }
            // agent:done is sent right before runAgent resolves; give the tap a moment.
            await withTimeout(done, 500, undefined);
            current = null;
        }
        const wallMs = Date.now() - t0;
        taskLoop.disable();
        // Let in-flight usage notifications (cloned JSON bodies) land.
        await sleep(300);
        runCost += usage.costUsd;
        if (runCost >= cfg.maxCostUsd) budgetHit = true;

        const checks = setupError ? [] : await runChecks(cfg, deps, sessionId, task, answer ?? "");
        const success = !setupError && !timedOut && !budgetAbort && checks.length > 0 && checks.every(c => c.pass);
        const agentWc = await agentTab(deps, sessionId);
        const result = {
            id: task.id,
            success,
            checks,
            steps: usage.calls.agent ?? 0,
            llmCalls: usage.calls,
            byRole: Object.fromEntries(Object.entries(usage.byRole).map(([k, v]) => [k, { ...v, costUsd: +v.costUsd.toFixed(6) }])),
            tokens: { prompt: usage.prompt, completion: usage.completion, cached: usage.cached },
            costUsd: +usage.costUsd.toFixed(6),
            costEstimated: usage.estimated,
            wallMs,
            error: setupError ?? error,
            answer,
            warnings,
            approvals,
            finalUrl: agentWc && !agentWc.isDestroyed() ? agentWc.getURL() : null,
            eventLoop: loopStats(taskLoop),
            pageEnv,
            trace,
        };
        results.push(result);
        live({ type: "result", id: task.id, success, steps: result.steps, costUsd: result.costUsd, wallMs, error: result.error });
        console.log(`[EVAL] (${index + 1}/${cfg.tasks.length}) ${task.id}: ${success ? "PASS" : "FAIL"} steps=${result.steps} cost=$${result.costUsd.toFixed(4)} time=${(wallMs / 1000).toFixed(1)}s${result.error ? ` error=${result.error}` : ""}`);
        for (const c of checks) if (!c.pass) console.log(`[EVAL]     check ${c.type} failed: ${c.detail}`);
        await write(true);
    }

    offUsage();
    tap = null;
    runLoop.disable();
    live({ type: "end" });
    await write(false);
    console.log(`[EVAL] done. run cost=$${runCost.toFixed(4)}`);
}

type TaskUsage = {
    calls: Record<string, number>;
    prompt: number;
    completion: number;
    cached: number;
    costUsd: number;
    estimated: boolean;
    /** Per role: calls, tokens (decider/Jev reports input/output tokens; those are NOT in the totals above), cost. */
    byRole: Record<string, { calls: number; prompt: number; completion: number; cached: number; costUsd: number }>;
    onAgentTurn: () => void;
};

function newTaskUsage(): TaskUsage {
    return { calls: {}, prompt: 0, completion: 0, cached: 0, costUsd: 0, estimated: false, byRole: {}, onAgentTurn: () => {} };
}

function addUsage(t: TaskUsage, event: LlmUsageEvent) {
    t.calls[event.role] = (t.calls[event.role] ?? 0) + 1;
    const role = (t.byRole[event.role] ??= { calls: 0, prompt: 0, completion: 0, cached: 0, costUsd: 0 });
    role.calls++;
    const u = event.usage;
    if (!u) return;
    // Chat completions report prompt/completion tokens; only those go into the task totals.
    const prompt = Number(u.prompt_tokens) || 0;
    const completion = Number(u.completion_tokens) || 0;
    const cached = Number(u.prompt_tokens_details?.cached_tokens) || 0;
    t.prompt += prompt;
    t.completion += completion;
    t.cached += cached;
    // The decision model (Jev) reports input/output tokens instead.
    role.prompt += prompt || Number(u.input_tokens) || 0;
    role.completion += completion || Number(u.output_tokens) || 0;
    role.cached += cached;
    let cost = 0;
    if (typeof u.cost === "number") {
        cost = u.cost;
    } else if (prompt || completion) {
        t.estimated = true;
        cost = ((prompt - cached) * FALLBACK_PRICE_PER_M.prompt + cached * FALLBACK_PRICE_PER_M.cached + completion * FALLBACK_PRICE_PER_M.completion) / 1e6;
    }
    t.costUsd += cost;
    role.costUsd += cost;
}

async function agentTab(deps: EvalDeps, sessionId: string): Promise<Electron.WebContents | undefined> {
    const surface = await deps.callAgentTabs<AgentTabSurface>("surface", sessionId);
    return surface?.mode === "webview" && surface.wcId ? webContents.fromId(surface.wcId) ?? undefined : undefined;
}

/**
 * Whether the start page is really rendering: a locked screen or window occlusion makes pages
 * "hidden" (no paint, empty captures), which would corrupt screenshot/visual tasks.
 */
async function probePage(deps: EvalDeps, sessionId: string) {
    const wc = await agentTab(deps, sessionId);
    if (!wc || wc.isDestroyed()) return { visibility: null, canCapture: false, hooksPresent: false };
    const visibility = await withTimeout(wc.mainFrame.executeJavaScript("document.visibilityState").catch(() => null), 2000, null);
    const image = await withTimeout(wc.capturePage().catch(() => null), 3000, null);
    const size = image && !image.isEmpty() ? image.getSize() : null;
    // The agent's page hooks (Symbol-keyed, PLAN.md 1.3): the labeler silently degrades without them.
    const hooksPresent = await withTimeout(wc.mainFrame.executeJavaScript(`!!${AGENT_HOOKS_EXPR}`).catch(() => null), 2000, null);
    return { visibility: typeof visibility === "string" ? visibility : null, canCapture: !!size && size.width > 0 && size.height > 0, hooksPresent: hooksPresent === true };
}

/** Clean slate for a task: one tab, cleared page storage, reset test site, start URL loaded. */
async function resetForTask(cfg: EvalConfig, deps: EvalDeps, sessionId: string, startUrl: string) {
    const win = getMainWindow();
    if (!win) throw new Error("no main window");
    for (let i = 0; i < 30; i++) {
        const tabs = (await deps.callAgentTabs<AgentTabInfo[]>("listTabs", sessionId)) ?? [];
        if (tabs.length <= 1) break;
        win.webContents.send("agent:close-active-tab");
        await sleep(300);
    }
    await fetch(`${cfg.siteUrl}/api/reset`, { method: "POST" });
    await session.fromPartition(deps.partition).clearStorageData({
        storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage", "websql", "filesystem"],
    });
    await deps.callAgentTabs("navigate", sessionId, startUrl);
    const deadline = Date.now() + 25_000;
    const target = new URL(startUrl);
    while (Date.now() < deadline) {
        await sleep(400);
        const wc = await agentTab(deps, sessionId);
        if (!wc || wc.isDestroyed() || wc.isLoading()) continue;
        try {
            const url = new URL(wc.getURL());
            if (url.host === target.host) {
                await sleep(500);
                return;
            }
        } catch { /* about:blank etc. */ }
    }
    throw new Error(`start page did not load: ${startUrl}`);
}

async function runChecks(cfg: EvalConfig, deps: EvalDeps, sessionId: string, task: EvalTask, answer: string) {
    const out: { type: string; pass: boolean; detail: string }[] = [];
    let serverState: any = null;
    const agentWc = await agentTab(deps, sessionId);
    for (const check of task.checks) {
        let pass = false;
        let detail = "";
        try {
            if (check.type === "answer") {
                ({ pass, detail } = textMatches(answer, check));
                if (!pass) detail += ` (answer: ${JSON.stringify(answer.slice(0, 200))})`;
            } else if (check.type === "url" || check.type === "pageText") {
                const tabsToCheck = check.tab === "any" ? guestWebContents() : agentWc ? [agentWc] : [];
                const seen: string[] = [];
                for (const wc of tabsToCheck) {
                    const text = check.type === "url" ? wc.getURL() : await pageText(wc);
                    seen.push(check.type === "url" ? text : wc.getURL());
                    const r = textMatches(text, check);
                    if (r.pass) { pass = true; detail = "ok"; break; }
                    detail = r.detail;
                }
                if (!pass) detail = `${detail || "no tab"} (tabs: ${seen.join(", ")})`;
            } else if (check.type === "server") {
                if (!serverState) serverState = await (await fetch(`${cfg.siteUrl}/api/state`)).json();
                const records: any[] = Array.isArray(serverState?.[check.collection ?? ""]) ? serverState[check.collection!] : [];
                const where = check.where ?? {};
                const hits = records.filter(r => Object.entries(where).every(([k, v]) => fieldMatches(r?.[k], v)));
                const min = check.minCount ?? 1;
                pass = hits.length >= min && (check.maxCount === undefined || hits.length <= check.maxCount);
                detail = pass ? "ok" : `${hits.length} matching of ${records.length} in "${check.collection}" (want ${min}${check.maxCount !== undefined ? `..${check.maxCount}` : "+"}); records: ${JSON.stringify(records).slice(0, 300)}`;
            }
        } catch (e: any) {
            pass = false;
            detail = `check error: ${e?.message ?? e}`;
        }
        if (check.not) { pass = !pass; detail = pass ? "ok (negated)" : "negated check matched"; }
        out.push({ type: check.type, pass, detail });
    }
    return out;
}
