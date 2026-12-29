/**
 * Code-written text for what the agent does (PLAN.md 2.11): one line per call for the sidebar feed
 * and the approval card. It is built from the command, never from the model's wording, so page text
 * can't steer what the user reads. Values typed into sensitive fields are masked.
 */
import { maskFieldValue, maskSensitiveText, type SensitiveFieldKind } from "./safety";
import type { ActionCommand } from "./tools";

/** `button "Save" (expanded)` -> `"Save"`; a description with no quoted name stays as it is. */
function elementName(description: string): string {
    const quoted = description.match(/"([^"]+)"/);
    return quoted ? `"${quoted[1]}"` : description;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The host of `url`, or "" when there is none. */
export function hostOf(url?: string): string {
    if (!url) return "";
    try {
        return new URL(url).host;
    } catch {
        return "";
    }
}

/** `Click "Search"`, `Type "shoes" into "Search"`, `Open https://…`. */
export function describeAction(cmd: ActionCommand, sensitiveLabels: ReadonlyMap<string, SensitiveFieldKind> = new Map()): string {
    const el = "element" in cmd && cmd.element ? ` ${elementName(cmd.element)}` : "";
    switch (cmd.type) {
        case "agent:click": {
            const times = cmd.clickCount === 2 ? "Double-click" : cmd.clickCount >= 3 ? "Triple-click" : "Click";
            return `${times}${el || " on the page"}`;
        }
        case "agent:fill": {
            const value = maskFieldValue(cmd.text, sensitiveLabels.get(cmd.label));
            return `Type "${clip(maskSensitiveText(value), 120)}" into${el}${cmd.pressEnter ? ", then press Enter" : ""}`;
        }
        case "agent:type": return `Type "${clip(maskSensitiveText(cmd.text), 120)}"${cmd.pressEnter ? ", then press Enter" : ""}`;
        case "agent:select": return `Choose "${cmd.option}" in${el}`;
        case "agent:keypress": return `Press ${cmd.key}`;
        case "agent:navigate": return `Open ${clip(cmd.url, 200)}`;
        case "agent:scroll": {
            const dir = Math.abs(cmd.deltaY) >= Math.abs(cmd.deltaX)
                ? (cmd.deltaY === 0 ? "" : cmd.deltaY < 0 ? "down" : "up")
                : (cmd.deltaX < 0 ? "right" : "left");
            return `Scroll${dir ? ` ${dir}` : ""}${el ? ` in${el}` : ""}`;
        }
        case "agent:close_tab": return `Close tab ${cmd.tab}`;
        case "agent:wait": return `Wait ${Math.round(cmd.seconds)}s`;
    }
}
