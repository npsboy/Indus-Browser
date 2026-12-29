/**
 * zod field builders for tool arguments. Each one keeps the JSON type the model is shown
 * (string / number / integer / boolean / enum) while accepting the loose forms models
 * actually send: numbers for text fields (label 12), numeric strings for numbers
 * ("2"), "true" / "false" for booleans, and null for a left-out optional field.
 */
import { z } from "zod";

/** A finite number from a number or a numeric string, else null. */
export function toNumberIfFinite(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
        const parsed = Number(value.trim());
        if (value.trim() !== "" && Number.isFinite(parsed)) return parsed;
    }
    return null;
}

const nullToUndefined = (v: unknown) => (v === null ? undefined : v);

function textish(v: unknown): unknown {
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    return nullToUndefined(v);
}

function numberish(v: unknown): unknown {
    if (v === null || v === "") return undefined;
    if (typeof v === "string") return toNumberIfFinite(v) ?? v;
    return v;
}

function flagish(v: unknown): unknown {
    if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (s === "true") return true;
        if (s === "false") return false;
    }
    return nullToUndefined(v);
}

/** Same reading as the approval gate's risk flag: any word but false/no/none/low/safe/0 flags it. */
function riskish(v: unknown): unknown {
    if (typeof v === "string") {
        const r = v.trim().toLowerCase();
        return r !== "" && !["false", "no", "none", "low", "safe", "0"].includes(r);
    }
    return nullToUndefined(v);
}

function choiceish(v: unknown): unknown {
    return typeof v === "string" ? v.trim().toLowerCase() : nullToUndefined(v);
}

// Optional fields put `.optional()` inside the preprocess, so a null (turned into undefined)
// still counts as left out; the JSON schema leaves them out of `required` either way.

export const text = (description: string) => z.preprocess(textish, z.string()).describe(description);
export const optText = (description: string) => z.preprocess(textish, z.string().optional()).describe(description);
export const num = (description: string) => z.preprocess(numberish, z.number()).describe(description);
export const optNum = (description: string) => z.preprocess(numberish, z.number().optional()).describe(description);
export const optInt = (description: string) => z.preprocess(numberish, z.int().optional()).describe(description);
export const optFlag = (description: string) => z.preprocess(flagish, z.boolean().optional()).describe(description);
export const optRisk = (description: string) => z.preprocess(riskish, z.boolean().optional()).describe(description);
export const choice = <const T extends readonly [string, ...string[]]>(values: T, description: string) =>
    z.preprocess(choiceish, z.enum(values)).describe(description);
export const optChoice = <const T extends readonly [string, ...string[]]>(values: T, description: string) =>
    z.preprocess(choiceish, z.enum(values).optional()).describe(description);

/** A checklist item; "[x] Buy milk" / "Buy milk" strings are read as items too. */
function itemish(v: unknown): unknown {
    if (typeof v === "string") {
        const m = v.trim().match(/^(?:[-*]\s*)?\[([ xX✓-]?)\]\s*(?:\d+[.)]\s*)?(.*)$/);
        return m ? { text: m[2], done: m[1].toLowerCase() === "x" || m[1] === "✓" } : { text: v };
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
        const o = v as Record<string, unknown>;
        return { ...o, text: textish(o.text ?? o.item ?? o.task), done: flagish(o.done ?? o.checked) };
    }
    return v;
}

export const checklistItems = (description: string) => z.array(z.preprocess(itemish, z.object({
    text: z.string().describe("The step, in a few words."),
    done: z.boolean().optional().describe("true once the step is finished."),
}))).describe(description);
