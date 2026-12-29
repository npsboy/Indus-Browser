/**
 * Tools shared by label and grid targeting. Where the two modes word a tool differently
 * for the model, the factory takes the wording; the schema shape and parsing are shared.
 */
import { z } from "zod";
import { defineTool, type ToolDefinition } from "./registry";
import { checklistItems, num, optChoice, optFlag, optInt, optRisk, optText, text } from "./fields";

/** Shared by every action tool: saved to the notepad as part of the action, at no extra step. */
export const noteField = () => optText("Optional. A fact to save in your notepad as part of this action, at no extra step: something from this page you will need after leaving it (a price, code, address, the best option so far). Leave it out for routine steps: your earlier steps and their results stay in the conversation.");

/** Shared by every page-changing action: the model flags actions it judges sensitive, so the approval gate can ask the user. */
export const riskField = () => optRisk("Set true if this action may be sensitive or hard to undo: spending money, placing an order, sending a message or email, deleting something, changing account or security settings, or sharing personal data. The user may be asked to approve it first.");

/**
 * Only for actions that may need approval (those with `risk`): a short reason the user sees on the approval
 * card as "Agent says", under the exact action line. Not asked for on routine calls.
 */
export const reasonField = () => optText("Only when you set risk to true: one short sentence telling the user why this action is needed, shown to them if they are asked to approve it. Leave it out on every other call.");

/** The model's own risk flag and reason, only when it set them (the gate reads a missing flag as "not flagged"). */
export const riskOf = (risk: boolean | undefined, reason?: string) => ({
    ...(risk === undefined ? {} : { risk }),
    ...(reason !== undefined && reason.trim() !== "" ? { reason: reason.trim() } : {}),
});

export function typeTool(description: string): ToolDefinition {
    return defineTool({
        name: "type",
        kind: "action",
        description,
        schema: z.object({
            text: text("The text to input."),
            press_enter: optFlag("Press Enter after typing, e.g. to submit a search. Defaults to false."),
            note: noteField(),
            risk: riskField(),
            reason: reasonField(),
        }),
        toCommand: a => ({ type: "agent:type", text: a.text, pressEnter: a.press_enter === true, ...riskOf(a.risk, a.reason) }),
    });
}

export function keypressTool(): ToolDefinition {
    return defineTool({
        name: "keypress",
        kind: "action",
        description: "Simulate a key press.",
        schema: z.object({
            key: text("The key to press. Use special names for non-character keys, e.g. 'Enter', 'Tab', 'ArrowDown'."),
            note: noteField(),
            risk: riskField(),
            reason: reasonField(),
        }),
        toCommand: a => ({ type: "agent:keypress", key: a.key, ...riskOf(a.risk, a.reason) }),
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
            note: noteField(),
            risk: riskField(),
            reason: reasonField(),
        }),
        // Left out means a new tab (or switching to the tab that already shows the URL).
        toCommand: a => ({ type: "agent:navigate", url: a.url, newTab: a.new_tab !== false, ...riskOf(a.risk, a.reason) }),
    });
}

export function closeTabTool(): ToolDefinition {
    return defineTool({
        name: "close_tab",
        kind: "action",
        description: "Close one of the tabs you opened for this task (the tabs listed under \"Open tabs\" that are in your own tab group). Use it to tidy up tabs you no longer need. You can't close the user's other tabs, nor your last tab.",
        schema: z.object({
            tab: num("The tab's number from the \"Open tabs\" list, e.g. 3 for \"Tab 3\"."),
            note: noteField(),
        }),
        toCommand: a => ({ type: "agent:close_tab", tab: Math.round(a.tab) }),
    });
}

export function waitTool(): ToolDefinition {
    return defineTool({
        name: "wait",
        kind: "action",
        description: "Wait a number of seconds (at most 30), then look at the page again. After each action the page is already given time to settle, so only use this when it needs longer: right after an action whose effect takes time, e.g. after your move in a board game, to let the opponent reply; or while something is still loading or playing. Call it again if the page still needs time.",
        schema: z.object({
            seconds: num("Seconds to wait, from 0 to 30 (longer waits are cut to 30)."),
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
        }),
        toCommand: a => ({ type: "agent:write_notes", text: a.text, mode: a.mode ?? "append", ...(a.find !== undefined ? { find: a.find } : {}) }),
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

export function planTool(): ToolDefinition {
    return defineTool({
        name: "plan",
        kind: "meta",
        description: "Write or update your checklist for a task with several steps or items. Send the WHOLE list each time: the first time to plan, later to tick items off (done: true) or revise them. It takes effect at once, can go in the same reply as an action, is shown to you every step and to the user as progress. Skip it for simple tasks.",
        schema: z.object({
            items: checklistItems("The checklist, in order: short items, each with done true once finished."),
        }),
        toCommand: a => ({ type: "agent:plan", items: a.items.map(i => ({ text: i.text, done: i.done === true })) }),
    });
}
