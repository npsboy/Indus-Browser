// Labels for the Approval mode setting (src/agent/safety/sensitiveAction.ts has the rules).

export const APPROVAL_MODE_ORDER: ApprovalMode[] = ["strict", "balanced", "autonomous"];

export const APPROVAL_MODE_INFO: Record<ApprovalMode, { label: string; detail: string }> = {
  strict: { label: "Strict", detail: "Asks before every action that changes something: clicks, typing, submitting, opening pages. Also asks before the chat reads a page." },
  balanced: { label: "Balanced", detail: "Asks only before sensitive actions, like paying, sending a message, deleting something or changing account settings." },
  autonomous: { label: "Autonomous", detail: "Routine actions never ask. Payments, account changes and password or card fields still do." },
};

export const APPROVAL_MODE_ALWAYS_ON =
  "In every mode, passwords, card numbers and codes are masked before anything is sent to a model, and the agent and chat always ask first in incognito tabs and on sensitive sites (banking, payments, account security).";
