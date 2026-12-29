/**
 * Tools for label targeting mode: elements are picked by their number label
 * (one per interactive element), listed in the page snapshot and drawn on the screenshot.
 */
import { z } from "zod";
import { createToolRegistry, defineTool, type LabelTarget, type ParseContext, type ToolDefinition } from "./registry";
import { choice, optInt, optFlag, optNum, optText, text } from "./fields";
import {
    explanationField, finalAnswerTool, keypressTool, navigateTool, noteField, planTool, readPageTool,
    requestTakeoverTool, riskField, riskOf, typeTool, waitTool, warnTool, writeNotesTool,
} from "./common";

/** The element a label names on the current screen. Accepts "12", 12 and "[12]". */
export function findLabeledElement<T extends LabelTarget>(elements: readonly T[], label: string): T | undefined {
    const key = label.trim().replace(/^\[|\]$/g, "");
    return elements.find(e => e.label === key);
}

const noSuchLabel = (label: string) => ({ failed: `failed: no element with label ${JSON.stringify(label)} on the current screen` });

/** click_count: 1–3, anything else is clamped (0 or left out = a single click). */
export function clampClickCount(count: number | undefined): number {
    return Math.max(1, Math.min(3, Math.round(count || 1)));
}

const click = defineTool({
    name: "click",
    kind: "action",
    description: "Click an interactive element, identified by its number label (from the page snapshot or the screenshot).",
    schema: z.object({
        label: text("The number label of the element to click, e.g. \"12\"."),
        click_count: optInt("1 for a single click, 2 for a double click. Defaults to 1."),
        explanation: explanationField("one tiny sentence describing what you just clicked."),
        note: noteField(),
        risk: riskField(),
    }),
    toCommand: (a, ctx) => {
        const el = findLabeledElement(ctx.elements, a.label);
        if (!el) return noSuchLabel(a.label);
        return { type: "agent:click", label: el.label, x: el.cx, y: el.cy, clickCount: clampClickCount(a.click_count), element: el.description, ...riskOf(a.risk) };
    },
});

const fill = defineTool({
    name: "fill",
    kind: "action",
    description: "Put text into a text field (input, textarea or editable area), identified by its label, replacing what's in it. No need to click the field first. Use `type` instead for games, canvases or widgets that need real keystrokes.",
    schema: z.object({
        label: text("The number label of the field."),
        text: text("The text to put in the field."),
        press_enter: optFlag("Press Enter afterwards, e.g. to submit a search. Defaults to false."),
        explanation: explanationField("one tiny sentence describing what you filled in."),
        note: noteField(),
        risk: riskField(),
    }),
    toCommand: (a, ctx) => {
        const el = findLabeledElement(ctx.elements, a.label);
        if (!el) return noSuchLabel(a.label);
        return { type: "agent:fill", label: el.label, text: a.text, pressEnter: a.press_enter === true, element: el.description, ...riskOf(a.risk) };
    },
});

const selectOption = defineTool({
    name: "select_option",
    kind: "action",
    description: "Choose an option in a native dropdown (`select` element), identified by its label, by the option's text. For custom dropdowns, click to open them and click the option instead.",
    schema: z.object({
        label: text("The number label of the dropdown."),
        option: text("The visible text (or value) of the option to choose."),
        explanation: explanationField("one tiny sentence describing what you chose."),
        note: noteField(),
        risk: riskField(),
    }),
    toCommand: (a, ctx) => {
        const el = findLabeledElement(ctx.elements, a.label);
        if (!el) return noSuchLabel(a.label);
        return { type: "agent:select", label: el.label, option: a.option, element: el.description, ...riskOf(a.risk) };
    },
});

const VIEW_MODES = ["text", "screenshot_once", "screenshot_always"] as const;
/** The old set_mode names, for a model that still uses them. */
const VIEW_ALIASES: Record<string, (typeof VIEW_MODES)[number]> = { dom: "text", visual: "screenshot_always", screenshot: "screenshot_once" };

/** "Screenshot once", "screenshot-once" and the old mode names are read as the view modes. */
function viewModeish(v: unknown): unknown {
    if (typeof v !== "string") return v ?? undefined;
    const mode = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
    return VIEW_ALIASES[mode] ?? mode;
}

const view = defineTool({
    name: "view",
    kind: "meta",
    description: "Choose how you see the page from your next step on. It takes effect at once and can go in the same reply as an action (e.g. a click, then view \"screenshot_once\" to see its effect). \"text\" (default, fastest): a text snapshot of the page every step, no screenshot. \"screenshot_once\": a labelled screenshot with your next step only, when layout, images, colours or positions matter, or the snapshot doesn't explain what's going on. \"screenshot_always\": a labelled screenshot every step, for canvas, game, map or very visual pages; go back to \"text\" once you no longer need it.",
    schema: z.object({
        mode: z.preprocess(viewModeish, z.enum(VIEW_MODES)).describe("How to see the page: \"text\", \"screenshot_once\" or \"screenshot_always\"."),
        explanation: explanationField("one tiny sentence describing what you need to see."),
    }),
    toCommand: a => ({ type: "agent:view", mode: a.mode }),
});

/** Scroll by a fraction of the screen, anchored on the page's centre or on a labelled element. */
export function labelScrollCommand(a: { direction: "up" | "down" | "left" | "right"; amount?: number; label?: string }, ctx: ParseContext) {
    let anchor = { x: Math.round(ctx.winW / 2), y: Math.round(ctx.winH / 2) };
    let element: string | undefined;
    if (a.label !== undefined && a.label !== "") {
        const el = findLabeledElement(ctx.elements, a.label);
        if (!el) return noSuchLabel(a.label);
        anchor = { x: el.cx, y: el.cy };
        element = el.description;
    }
    const amount = a.amount ?? 0.75;
    // Electron's mouseWheel convention is inverted vs WheelEvent: positive = up/left.
    let deltaX = 0;
    let deltaY = 0;
    if (a.direction === "down") deltaY = -Math.round(amount * ctx.winH);
    else if (a.direction === "up") deltaY = Math.round(amount * ctx.winH);
    else if (a.direction === "right") deltaX = -Math.round(amount * ctx.winW);
    else deltaX = Math.round(amount * ctx.winW);
    return { type: "agent:scroll" as const, x: anchor.x, y: anchor.y, deltaX, deltaY, ...(element !== undefined ? { element } : {}) };
}

const scroll = defineTool({
    name: "scroll",
    kind: "action",
    description: "Scroll the page, or a scrollable element on it.",
    schema: z.object({
        direction: choice(["up", "down", "left", "right"], "Which way to scroll."),
        amount: optNum("How far to scroll, as a fraction of the screen: 0.5 = half a screen, 1 = a full screen. Defaults to 0.75."),
        label: optText("Optional. Label of an element inside the scrollable area to scroll (e.g. a sidebar or list). Omit to scroll the main page."),
        explanation: explanationField("one tiny sentence describing why you are scrolling there."),
        note: noteField(),
    }),
    toCommand: labelScrollCommand,
});

/** In the order the model is shown them. */
export const LABEL_MODE_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
    click,
    typeTool("Input text into the currently focused field. Click the field first if it is not focused."),
    fill,
    selectOption,
    view,
    keypressTool(),
    navigateTool({
        url: "The URL to navigate to. Use an existing tab's url to switch to it, or \"back\" to go back.",
        newTab: "Whether to open the URL in a new tab.",
    }),
    scroll,
    waitTool(),
    requestTakeoverTool(),
    warnTool("Warn the user when the very next step is a sensitive action such as login, payment or posting in public. Warn only at the last possible moment, and only if you absolutely cannot proceed even one step further."),
    writeNotesTool({
        description: "Save a fact to your notepad (your scratchpad). Older page snapshots are dropped from the conversation, so you forget a page's content once you leave it: note anything from it you'll need later, e.g. information found, options you're comparing (price, rating) and your current best pick, constraints like minimum quantities. Your notes are shown back to you in every later step and are kept when a long conversation is summarised. Track the steps of a task with `plan`, not here.",
        text: "The text to save. With mode \"edit\": the new text that replaces `find` (an empty string deletes it).",
        mode: "\"append\" adds to the end of your notes (default). \"edit\" replaces the exact text in `find` with `text`; use it to update a fact or delete an outdated line without rewriting everything. \"replace\" overwrites all your notes, e.g. to tidy up.",
    }),
    planTool(),
    readPageTool({
        description: "Extract the full text of the current page, including off-screen parts. Use it instead of scrolling screen by screen when the task needs you to read a long page (article, documentation, long list or thread). The text is shown in the next step only, so note anything you need. By default you get the main content only (menus, sidebars and footer left out), up to the first 5000 words, which is enough for nearly every page.",
        maxWords: "Optional. How many words of the page to return. Leave it out for the default (up to 5000 words); set it only when an earlier read_page said the page was cut short and you need more.",
        wholePage: "Optional. Read everything, including menus, sidebars and the footer, instead of just the main content. Leave it out unless the main content lacked what you need (e.g. contact details in the footer).",
    }),
    finalAnswerTool({
        description: "Conclude with a final answer to the user's original request. Use it once the entire task is reasonably complete.",
        answer: "The final answer for the user in plain natural language (Markdown like bullet points is fine): a short summary of what you did and found. Never JSON or any other data format.",
    }),
];

export const LABEL_MODE_REGISTRY = createToolRegistry(LABEL_MODE_TOOL_DEFINITIONS);
