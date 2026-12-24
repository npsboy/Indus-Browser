/**
 * Tools shared by label and grid targeting. Where the two modes word a tool differently
 * for the model, the factory takes the wording; the schema shape and parsing are shared.
 */
import { z } from "zod";
import { defineTool, type ToolDefinition } from "./registry";
import { num, optChoice, optFlag, optInt, optRisk, optText, text } from "./fields";

/** Shared by every action tool: saved to the notepad as part of the action, at no extra step. */
export const noteField = () => optText("Short log line saved to your notepad (your memory) as part of this action. Fill it in on nearly every action: what you saw, decided and why, what is done or already checked (e.g. \"Checked the whole cart: only AAA batteries + Oreos, nothing extra\"). Leave empty only if this step taught you nothing new.");

/** Shared by every page-changing action: the model flags actions it judges sensitive, so the approval gate can ask the user. */
export const riskField = () => optRisk("Set true if this action may be sensitive or hard to undo: spending money, placing an order, sending a message or email, deleting something, changing account or security settings, or sharing personal data. The user may be asked to approve it first.");

export const explanationField = (description: string) => optText(description);

/** The model's own risk flag, only when it set one (the gate reads a missing flag as "not flagged"). */
export const riskOf = (risk: boolean | undefined) => (risk === undefined ? {} : { risk });

export function typeTool(description: string): ToolDefinition {
    return defineTool({
        name: "type",
        kind: "action",
        description,
        schema: z.object({
            text: text("The text to input."),
            press_enter: optFlag("Press Enter after typing, e.g. to submit a search. Defaults to false."),
            explanation: explanationField("one tiny sentence describing what you just typed."),
            note: noteField(),
            risk: riskField(),
        }),
        toCommand: a => ({ type: "agent:type", text: a.text, pressEnter: a.press_enter === true, ...riskOf(a.risk) }),
    });
}

export function keypressTool(): ToolDefinition {
    return defineTool({
        name: "keypress",
        kind: "action",
        description: "Simulate a key press.",
        schema: z.object({
            key: text("The key to press. Use special names for non-character keys, e.g. 'Enter', 'Tab', 'ArrowDown'."),
            explanation: explanationField("one tiny sentence describing what you just did with the key press."),
            note: noteField(),
            risk: riskField(),
        }),
        toCommand: a => ({ type: "agent:keypress", key: a.key, ...riskOf(a.risk) }),
    });
}

export function navigateTool(texts: { url: string; newTab: string }): ToolDefinition {
    return defineTool({
        name: "navigate",
        kind: "action",
        description: "Navigate to a specific URL.",
        schema: z.object({
            url: text(texts.url),
            new_tab: optFlag(texts.newTab),
            explanation: explanationField("one tiny sentence describing why you are navigating there."),
            note: noteField(),
            risk: riskField(),
        }),
        // Left out means a new tab (or switching to the tab that already shows the URL).
        toCommand: a => ({ type: "agent:navigate", url: a.url, newTab: a.new_tab !== false, ...riskOf(a.risk) }),
    });
}

export function waitTool(): ToolDefinition {
    return defineTool({
        name: "wait",
        kind: "action",
        description: "Wait a number of seconds (at most 30), then look at the page again. After each action the page is already given time to settle, so only use this when it needs longer: right after an action whose effect takes time, e.g. after your move in a board game, to let the opponent reply; or while something is still loading or playing. Call it again if the page still needs time.",
        schema: z.object({
            seconds: num("Seconds to wait, from 0 to 30 (longer waits are cut to 30)."),
            explanation: explanationField("one tiny sentence describing why you need to wait."),
            note: noteField(),
        }),
        toCommand: a => ({ type: "agent:wait", seconds: a.seconds }),
    });
}

export function requestTakeoverTool(): ToolDefinition {
    return defineTool({
        name: "request_takeover",
        kind: "meta",
        description: "Hand control to the user for a step they should do themselves, such as signing in, entering a password or one-time code, or entering payment details. The run pauses until the user clicks \"Done, continue\"; you then see the page as they left it.",
        schema: z.object({
            reason: text("What the user should do, in one short sentence, e.g. \"Please sign in to your GitHub account.\""),
        }),
        toCommand: a => ({ type: "agent:request_takeover", reason: a.reason.trim() || "Please complete this step yourself." }),
    });
}

export function warnTool(description: string): ToolDefinition {
    return defineTool({
        name: "warn",
        kind: "end",
        description,
        schema: z.object({
            message: text("The warning message to show the user."),
        }),
        toCommand: a => ({ type: "agent:warn", message: a.message }),
    });
}

export function writeNotesTool(texts: { description: string; text: string; mode: string }): ToolDefinition {
    return defineTool({
        name: "write_notes",
        kind: "meta",
        description: texts.description,
        schema: z.object({
            text: text(texts.text),
            mode: optChoice(["append", "replace", "edit"], texts.mode),
            find: optText("Only for mode \"edit\": the exact text in your notepad to overwrite, copied character for character. Include enough of it to be unique (e.g. a whole line)."),
            explanation: explanationField("one tiny sentence describing what you are noting down."),
        }),
        toCommand: a => ({ type: "agent:write_notes", text: a.text, mode: a.mode ?? "append", ...(a.find !== undefined ? { find: a.find } : {}) }),
    });
}

export function readNotesTool(): ToolDefinition {
    return defineTool({
        name: "read_notes",
        kind: "meta",
        description: "Read your full notepad. Only needed when your notes are too long to be shown to you automatically.",
        schema: z.object({
            explanation: explanationField("one tiny sentence describing why you are reading your notes."),
        }),
        toCommand: () => ({ type: "agent:read_notes" }),
    });
}

export function readPageTool(texts: { description: string; maxWords: string; wholePage: string }): ToolDefinition {
    return defineTool({
        name: "read_page",
        kind: "meta",
        description: texts.description,
        schema: z.object({
            max_words: optInt(texts.maxWords),
            whole_page: optFlag(texts.wholePage),
            explanation: explanationField("one tiny sentence describing why you are reading the page."),
        }),
        toCommand: a => ({ type: "agent:read_page", ...(a.max_words !== undefined ? { maxWords: a.max_words } : {}), wholePage: a.whole_page === true }),
    });
}

export function finalAnswerTool(texts: { description: string; answer: string }): ToolDefinition {
    return defineTool({
        name: "final_answer",
        kind: "end",
        description: texts.description,
        schema: z.object({
            answer: text(texts.answer),
        }),
        toCommand: a => ({ type: "agent:final_answer", text: a.answer }),
    });
}
