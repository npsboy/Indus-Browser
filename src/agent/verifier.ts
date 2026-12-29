/**
 * Optional end-of-run verifier (PLAN.md 2.2; decided in "Decisions taken during
 * implementation"): before a final answer is accepted, a stronger model (role `verifier`)
 * checks that the whole request is done. Only for long or risky runs: the checklist had 4+
 * items during the run, or the approval gate fired. Its reply is a tool call with a schema
 * (no JSON mode). Pure request/response code; agent.ts sends it.
 */
import { z } from "zod";
import { buildMessages, readCompletion } from "./llm";
import { parametersSchema } from "./tools/registry";
import { formatChecklist, type ChecklistItem } from "./transcript";

/** Checklist size from which a run counts as long. */
export const VERIFY_MIN_CHECKLIST_ITEMS = 4;
/** Times a final answer can be sent back as unfinished in one run before it's accepted anyway. */
export const MAX_VERIFIER_REJECTIONS = 2;

/** Whether this run's final answer is checked: the checklist had 4+ items during the run, or the approval gate fired. */
export function shouldVerify(run: { maxChecklistItems: number; gateFired: boolean }): boolean {
    return run.maxChecklistItems >= VERIFY_MIN_CHECKLIST_ITEMS || run.gateFired;
}

const verdictSchema = z.object({
    done: z.boolean().describe("true if every part of the request is done (or the rest genuinely needs the user, or is impossible, and the answer says so)."),
    missing: z.string().optional().describe("When done is false: what is still left to do, short and concrete."),
});
export type Verdict = z.output<typeof verdictSchema>;

export const VERDICT_TOOL = {
    type: "function" as const,
    function: {
        name: "verdict",
        description: "Report whether the agent really finished the user's request.",
        parameters: parametersSchema(verdictSchema),
    },
};

export type VerifierInput = {
    /** The user's requests in this conversation, oldest first (the last is the current one). */
    requests: string[];
    checklist: readonly ChecklistItem[];
    notes: string;
    /** The run's steps, as text (renderForSummary). */
    steps: string;
    /** What the agent's page shows now (the newest observation), if known. */
    page?: string;
    answer: string;
};

const clipEnd = (text: string, max: number) => text.length > max ? `…${text.slice(-max)}` : text;

/** The request body for the verifier role. */
export function buildVerifierPayload(prompt: string, input: VerifierInput): Record<string, unknown> {
    const requests = input.requests.length > 1
        ? input.requests.map((r, i) => `${i + 1}. ${r}`).join("\n")
        : input.requests[0] ?? "(unknown)";
    const user = [
        `User's request${input.requests.length > 1 ? "s in this conversation, oldest first (the last one is the current message)" : ""}:\n${requests}`,
        input.checklist.length > 0 ? `Agent's checklist:\n${formatChecklist(input.checklist)}` : "",
        `Agent's notepad:\n${input.notes.trim() || "(empty)"}`,
        `Agent's steps (most recent last):\n${clipEnd(input.steps, 20_000) || "(none)"}`,
        input.page ? `The agent's page now:\n${clipEnd(input.page, 8_000)}` : "",
        `Final answer the agent wants to give:\n${input.answer}`,
    ].filter(Boolean).join("\n\n");
    return {
        messages: buildMessages([
            { role: "system", content: prompt, cache: true },
            { role: "user", content: user },
        ]),
        tools: [VERDICT_TOOL],
        // Not forced: Anthropic models behind OpenRouter reject tool_choice "required" or a named tool
        // (400 "type tool and any are not supported"). The prompt says to answer only via `verdict`;
        // a reply without it leaves the answer accepted (parseVerdict returns null).
        tool_choice: "auto",
        max_tokens: 400,
    };
}

/** Reads the verifier's reply; null if it has no usable verdict (the answer is then accepted). */
export function parseVerdict(data: unknown): Verdict | null {
    const call = readCompletion(data).toolCalls.find(c => c.name === "verdict");
    if (!call) return null;
    try {
        const parsed = verdictSchema.safeParse(JSON.parse(call.arguments || "{}"));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}
