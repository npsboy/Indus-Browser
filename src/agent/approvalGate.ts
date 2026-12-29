/**
 * Approval gate glue (PLAN.md 1.2): keeps the latest observation's safety verdict,
 * asks the user before sensitive page actions, and hands control to the user on
 * request. The rules themselves live in ./safety; this is the per-agent state and
 * the round trip to the sidebar. The executor calls `check` for every page action,
 * at its single execution point.
 */
import type { AgentApprovalBridge } from "./approvalTypes";
import type { LabelMap } from "./elementLabeler";
import {
    approvalNeeded, assessScannedPage, maskSensitiveText, parseApprovalMode,
    scanPageForSensitiveData, sensitiveLabelsFor,
    type ApprovalMode, type SensitiveFieldKind, type SensitiveScanResult, type SensitivityResult,
} from "./safety";
import { describeAction, hostOf } from "./actionText";
import { AGENT_HOOKS_ACCESSOR } from "./hooksKey";
import type { ActiveSurface } from "./surface";
import type { ActionCommand } from "./tools";

export type ApprovalGateDeps = {
    /** Without it, gated actions are denied (fail closed). */
    approvals?: AgentApprovalBridge;
    emit: (channel: string, payload?: unknown) => void;
    getSurface: () => Promise<ActiveSurface | null>;
    /** Throws when the run was stopped or paused (checked after the user answers). */
    throwIfStopped: () => void;
};

export type PageSafety = { scan: SensitiveScanResult | null; page: SensitivityResult };

export type ApprovalGate = {
    mode(): ApprovalMode;
    /**
     * Scans the agent's page for sensitive fields and decides whether it is a sensitive page;
     * remembered for the gate. The browser's own pages (renderer surface) aren't scanned.
     */
    assessPageSafety(surface: ActiveSurface, labels: LabelMap): Promise<PageSafety>;
    /** The latest observation's labels that are password / card / OTP / PIN fields. */
    sensitiveLabels(): Map<string, SensitiveFieldKind>;
    /** Null when `cmd` may run; otherwise the tool result for the model (denied, or no way to ask). */
    check(cmd: ActionCommand): Promise<string | null>;
    /** Hands control to the user (request_takeover tool, or loop escalation) until "Done, continue". */
    requestTakeover(reason: string, source: "model" | "stuck"): Promise<string>;
    /** True once the gate asked the user (or a takeover happened) during this run (the optional verifier uses it, PLAN.md 2.2). */
    firedThisRun(): boolean;
    resetForRun(): void;
    /** Stop: drops a pending approval card or takeover. */
    abortPending(): void;
};

/**
 * The approval card's line (PLAN.md 2.11): the exact action, written by code, plus the page's host,
 * e.g. `Click "Place order" on amazon.com`. Values typed into sensitive fields are masked. The model's own
 * reason never replaces it (it goes in `agentReason`).
 */
export function describeForApproval(cmd: ActionCommand, sensitiveLabels: ReadonlyMap<string, SensitiveFieldKind>, url?: string): string {
    const host = hostOf(url);
    return `${describeAction(cmd, sensitiveLabels)}${host ? ` on ${host}` : ""}`;
}

/** The model's optional reason for a gated action, cleaned for the card (masked, one line, short). */
export function agentReasonOf(cmd: ActionCommand): string | undefined {
    const reason = "reason" in cmd && typeof cmd.reason === "string" ? maskSensitiveText(cmd.reason).replace(/\s+/g, " ").trim() : "";
    return reason ? (reason.length > 200 ? `${reason.slice(0, 199)}…` : reason) : undefined;
}

export function createApprovalGate(deps: ApprovalGateDeps): ApprovalGate {
    const { approvals, emit, getSurface, throwIfStopped } = deps;

    /** The latest observation's sensitivity verdict for the agent's page. */
    let lastPageSafety: SensitivityResult | null = null;
    let lastSensitiveLabels: Map<string, SensitiveFieldKind> = new Map();
    let gateFired = false;
    let approvalCounter = 0;
    /** Aborted by Stop while an approval card or a takeover is waiting for the user. */
    let pendingAbort: AbortController | null = null;

    function mode(): ApprovalMode {
        return approvals?.mode() ?? parseApprovalMode(process.env.INDUS_APPROVAL_MODE);
    }

    async function assessPageSafety(surface: ActiveSurface, labels: LabelMap): Promise<PageSafety> {
        if (surface.kind !== "webview") {
            lastPageSafety = { sensitive: false, reasons: [], categories: [] };
            lastSensitiveLabels = new Map();
            return { scan: null, page: lastPageSafety };
        }
        const scan = await scanPageForSensitiveData(surface.wc.mainFrame, { hooksAccessor: AGENT_HOOKS_ACCESSOR });
        const page = assessScannedPage(scan, surface.wc.getURL());
        lastPageSafety = page;
        lastSensitiveLabels = await sensitiveLabelsFor(labels, { hooksAccessor: AGENT_HOOKS_ACCESSOR }).catch(() => new Map<string, SensitiveFieldKind>());
        return { scan, page };
    }

    async function check(cmd: ActionCommand): Promise<string | null> {
        const surface = await getSurface().catch(() => null);
        const currentUrl = surface?.kind === "webview" ? surface.wc.getURL() : undefined;
        const label = "label" in cmd ? cmd.label : undefined;
        const element = "element" in cmd ? cmd.element : undefined;
        const decision = approvalNeeded(mode(), {
            tool: cmd.type,
            target: element !== undefined || label !== undefined
                ? { description: element, fieldKind: label !== undefined ? lastSensitiveLabels.get(label) : undefined }
                : undefined,
            key: cmd.type === "agent:keypress" ? cmd.key : undefined,
            pressEnter: cmd.type === "agent:type" || cmd.type === "agent:fill" ? cmd.pressEnter : undefined,
            text: cmd.type === "agent:type" || cmd.type === "agent:fill" ? cmd.text : undefined,
            currentUrl,
            destinationUrl: cmd.type === "agent:navigate" ? cmd.url : undefined,
            risk: "risk" in cmd ? cmd.risk : undefined,
            incognito: false, // The agent only drives regular windows.
            page: surface?.kind === "webview" ? lastPageSafety : null,
        });
        if (!decision.needed) return null;
        gateFired = true;
        const summary = describeForApproval(cmd, lastSensitiveLabels, currentUrl);
        console.log(`[Agent] Approval needed (${mode()}): ${summary} — ${decision.reasons.join("; ")}`);
        if (!approvals) {
            return `not run: this action needs the user's approval (${decision.reasons.join("; ")}) and approval isn't available here. Don't retry it; explain in your final answer.`;
        }
        emit("agent:action", `Waiting for your approval: ${summary}`);
        pendingAbort = new AbortController();
        let answer: "allow" | "deny";
        try {
            answer = await approvals.requestApproval({
                id: `approval-${Date.now()}-${++approvalCounter}`,
                kind: "action",
                summary,
                agentReason: agentReasonOf(cmd),
                reasons: decision.reasons,
                tool: cmd.type.replace(/^agent:/, ""),
                url: currentUrl,
                alwaysOn: decision.alwaysOn,
            }, pendingAbort.signal);
        } finally {
            pendingAbort = null;
        }
        throwIfStopped();
        if (answer === "allow") {
            emit("agent:action", `Approved: ${summary}`);
            return null;
        }
        emit("agent:action", `Denied: ${summary}`);
        return `denied by the user: "${summary}" was not run. Don't retry it or work around it; choose another way that respects the denial, or stop and explain in your final answer.`;
    }

    async function requestTakeover(reason: string, source: "model" | "stuck"): Promise<string> {
        if (!approvals) return "failed: handing control to the user isn't available here; explain what the user needs to do in your final answer.";
        const surface = await getSurface().catch(() => null);
        emit("agent:action", `Your turn: ${reason}`);
        gateFired = true;
        pendingAbort = new AbortController();
        try {
            // No observation runs while the user has control: the loop is blocked right here.
            await approvals.requestTakeover({
                id: `takeover-${Date.now()}-${++approvalCounter}`,
                kind: "takeover",
                reason,
                url: surface?.kind === "webview" ? surface.wc.getURL() : undefined,
                source,
            }, pendingAbort.signal);
        } finally {
            pendingAbort = null;
        }
        throwIfStopped();
        emit("agent:action", "You handed control back; continuing.");
        return "the user finished and handed control back. Check the page before continuing: it may have changed.";
    }

    return {
        mode,
        assessPageSafety,
        sensitiveLabels: () => lastSensitiveLabels,
        check,
        requestTakeover,
        firedThisRun: () => gateFired,
        resetForRun() {
            gateFired = false;
            lastPageSafety = null;
            lastSensitiveLabels = new Map();
        },
        abortPending() {
            pendingAbort?.abort();
            pendingAbort = null;
        },
    };
}
