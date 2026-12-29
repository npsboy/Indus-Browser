/**
 * Tools for the legacy grid-coordinate targeting mode: elements are picked by the grid
 * coordinates drawn over the screenshot. Kept (PLAN.md 2.5): TARGETING_MODE can switch to it.
 */
import { z } from "zod";
import { createToolRegistry, defineTool, type ToolDefinition } from "./registry";
import { optText, text, toNumberIfFinite } from "./fields";
import {
    explanationField, finalAnswerTool, keypressTool, navigateTool, noteField, readNotesTool, readPageTool,
    requestTakeoverTool, riskField, riskOf, typeTool, waitTool, warnTool, writeNotesTool,
} from "./common";
import { clampClickCount } from "./labelTools";

/** Grid spacing as a fraction of the screenshot's width / height (mirrors screenshotProcessor.ts). */
const GRID_STEP = 0.015;

/** Reverse of gridLabel(): e.g. "a5" → 0-based grid index. Each letter covers 10 indices (a→0-9, b→10-19, …). */
export function parseGridLabel(label: string): number {
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const match = label.toLowerCase().match(/^([a-z])(\d+)$/);
    if (!match) throw new Error(`Invalid grid label: "${label}"`);
    return letters.indexOf(match[1]) * 10 + (parseInt(match[2], 10) - 1);
}

/** A column + row grid label (e.g. "c12", "b3") → pixel point in the screenshot (W × H). */
export function translateGridCoordinates(column: string, row: string, screenshotW: number, screenshotH: number): { x: number; y: number } {
    return {
        x: Math.round(parseGridLabel(column) * screenshotW * GRID_STEP),
        y: Math.round(parseGridLabel(row) * screenshotH * GRID_STEP),
    };
}

/** Grid labels, or numeric screenshot-pixel coordinates, → a point in the screenshot. Throws on anything else. */
export function resolveScreenshotPoint(xArg: string, yArg: string, screenshotW: number, screenshotH: number): { x: number; y: number } {
    const numericX = toNumberIfFinite(xArg);
    const numericY = toNumberIfFinite(yArg);
    if (numericX !== null && numericY !== null) {
        return {
            x: Math.max(0, Math.min(Math.round(numericX), screenshotW - 1)),
            y: Math.max(0, Math.min(Math.round(numericY), screenshotH - 1)),
        };
    }
    return translateGridCoordinates(xArg, yArg, screenshotW, screenshotH);
}

/** A count of grid columns / rows (sent as text in grid mode); left out = 0. */
function gridCount(value: string | undefined, field: string): number {
    if (value === undefined || value.trim() === "") return 0;
    const n = toNumberIfFinite(value);
    if (n === null) throw new Error(`\`${field}\` must be a number of grid steps, got ${JSON.stringify(value)}`);
    return n;
}

const click = defineTool({
    name: "click",
    kind: "action",
    description: "Click on a specific element in the UI.",
    schema: z.object({
        x: text("The column no of the element to click."),
        y: text("The row no of the element to click."),
        click_count: optText("The number of times to click. Can be 1 for a single click, 2 for a double click, etc."),
        explanation: explanationField("one tiny sentence describing what you just clicked."),
        note: noteField(),
        risk: riskField(),
    }),
    toCommand: (a, ctx) => {
        const shot = resolveScreenshotPoint(a.x, a.y, ctx.ssW, ctx.ssH);
        return {
            type: "agent:click",
            x: Math.round(shot.x * (ctx.winW / ctx.ssW)),
            y: Math.round(shot.y * (ctx.winH / ctx.ssH)),
            clickCount: clampClickCount(toNumberIfFinite(a.click_count) ?? 1),
            ...riskOf(a.risk),
        };
    },
});

const scroll = defineTool({
    name: "scroll",
    kind: "action",
    description: "Scroll to a specific part of the page.",
    schema: z.object({
        x: text("The column no to anchor the scrolling to."),
        y: text("The row no to anchor the scrolling to."),
        delta_x: optText("The no of columns to scroll by. Can be positive or negative. Horizontal scrolling is not used much."),
        delta_y: text("The no of rows to scroll by. Can be positive or negative."),
        explanation: explanationField("one tiny sentence describing why you are scrolling there."),
        note: noteField(),
    }),
    toCommand: (a, ctx) => {
        const shot = resolveScreenshotPoint(a.x, a.y, ctx.ssW, ctx.ssH);
        // delta_x / delta_y are column / row counts. Electron's mouseWheel convention is inverted
        // vs the web WheelEvent (positive deltaY = scroll UP), so a positive delta_y ("down") is negated.
        return {
            type: "agent:scroll",
            x: Math.round(shot.x * (ctx.winW / ctx.ssW)),
            y: Math.round(shot.y * (ctx.winH / ctx.ssH)),
            deltaX: -Math.round(gridCount(a.delta_x, "delta_x") * ctx.winW * GRID_STEP),
            deltaY: -Math.round(gridCount(a.delta_y, "delta_y") * ctx.winH * GRID_STEP),
        };
    },
});

/** In the order the model is shown them. */
export const GRID_MODE_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
    click,
    typeTool("Input text into a specific field in the UI."),
    keypressTool(),
    navigateTool({
        url: "The URL to navigate to. Use an existing tab's url to navigate to it. return \"back\" if you want to go back.",
        newTab: "Whether to open the URL in a new tab or not.",
    }),
    scroll,
    waitTool(),
    requestTakeoverTool(),
    warnTool("detect if the very next step is a sensitive action like login, payments, posting in public and so on and warn the user. Only warn at the last moment possible and only if you absolutely cannot proceed even a step further."),
    writeNotesTool({
        description: "Save something to your notepad (short-term memory). You forget what was on a page once you leave it, so note anything you will need later: information you found, options you are comparing (price, rating) and your current best pick, constraints like minimum quantities, and which steps are done. Your notes are shown back to you in every later step.",
        text: "The text to save. With mode \"edit\": the new text that takes the place of `find` (an empty string deletes it).",
        mode: "\"append\" adds to the end of your notes (default). \"edit\" overwrites one part: the exact text given in `find` is replaced by `text` — use it to update a fact, tick off a plan step or delete an outdated line without rewriting everything. To tick off a task or mark it completed, always edit its existing line (\"[ ] 2. …\" → \"[x] 2. …\") instead of appending a new note. \"replace\" overwrites all of your notes, e.g. to tidy up.",
    }),
    readNotesTool(),
    readPageTool({
        description: "Extract the full text of the current page and read it, including the parts that are off-screen. Useful when the task needs you to read through a long page — an article, documentation, a long list or a thread — instead of scrolling it screen by screen. The text is shown to you in the next step only, so note anything you need. By default you get only the main content (menus, sidebars and footer left out) and up to the first 5000 words; that is enough for nearly every page, so leave max_words out unless you were told the page was cut short and you really need the rest.",
        maxWords: "Optional. How many words of the page to return. Leave it out to use the default (up to 5000 words), which is the preferred choice. Only set it when an earlier read_page said the page was cut short and you need more of it.",
        wholePage: "Optional. Read everything on the page, including menus, sidebars and the footer, instead of just the main content. Leave it out unless the main content didn't have what you need (e.g. contact details in the footer).",
    }),
    finalAnswerTool({
        description: "Conclude the agent execution with a final answer to the user's original query/ task. Use this when you feel you have completed the entire task to a reasonable level.",
        answer: "The final answer for the user, written in plain natural language (Markdown like bullet points is fine): a short summary of what you did and found. Never JSON or any other data format.",
    }),
];

export const GRID_MODE_REGISTRY = createToolRegistry(GRID_MODE_TOOL_DEFINITIONS);
