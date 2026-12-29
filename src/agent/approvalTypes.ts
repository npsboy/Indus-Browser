import type { ApprovalMode } from "./safety";

/**
 * Contract between the agent runtime (agent.ts), main.ts and the sidebar for the approval gate
 * (PLAN.md 1.2) and user takeover. main.ts implements `AgentApprovalBridge` over IPC:
 *   main -> renderer  `agent:approval-request` (sessionId, AgentApprovalRequest)
 *   renderer -> main  `agent:approval-response` (sessionId, id, "allow" | "deny")   for kind "action"
 *   renderer -> main  `agent:takeover-done` (sessionId, id)                          for kind "takeover"
 *   main -> renderer  `agent:approval-cleared` (sessionId, id)   card no longer needed (answered, stopped, run ended)
 * Stop aborts `signal`; a pending action request then resolves "deny" and a takeover resolves.
 */
export type ActionApprovalRequest = {
    id: string;
    kind: "action";
    /** One code-written line for the card, e.g. `Click "Place order" on amazon.com`. */
    summary: string;
    /** The model's own short reason, shown below the summary as "Agent says"; never replaces it. */
    agentReason?: string;
    /** Why the gate fired, in plain words. */
    reasons: string[];
    tool: string;
    url?: string;
    /** True when an always-on rule (incognito, sensitive page, critical action) fired, i.e. the mode didn't matter. */
    alwaysOn: boolean;
};

export type TakeoverRequest = {
    id: string;
    kind: "takeover";
    /** What the user should do, e.g. "Please sign in to GitHub." */
    reason: string;
    url?: string;
    /** "model" = the agent asked; "stuck" = loop detection escalated to the user (PLAN.md 2.8). */
    source: "model" | "stuck";
};

export type AgentApprovalRequest = ActionApprovalRequest | TakeoverRequest;
export type ApprovalDecision = "allow" | "deny";

export type AgentApprovalBridge = {
    /** Current Approval mode (setting, or the INDUS_APPROVAL_MODE override). */
    mode(): ApprovalMode;
    requestApproval(request: ActionApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision>;
    /** Resolves when the user clicks "Done, continue" (or the run is stopped). */
    requestTakeover(request: TakeoverRequest, signal: AbortSignal): Promise<void>;
};
