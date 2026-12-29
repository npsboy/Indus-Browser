/**
 * Commands the tool registry builds from a model's tool call. Each tool's `toCommand`
 * produces one of these; the executor (page actions), the meta-tool handlers and the
 * loop (end tools) consume them. Replaces the old, unused `AgentCommand` type.
 */

/**
 * The model's own "this may be sensitive" flag, read by the approval gate (PLAN.md 1.2), and its optional
 * short `reason` for such an action, shown on the approval card under the code-written action line (2.11).
 */
type Risky = { risk?: boolean; reason?: string };

export type ClickCommand = Risky & {
    type: "agent:click";
    /** Surface (page CSS) pixels. For label clicks, the hit-tested point stored at extraction time. */
    x: number;
    y: number;
    /** 1–3 (double / triple click). */
    clickCount: number;
    /** Label mode: the element's label, re-resolved right before clicking. */
    label?: string;
    /** Label mode: the element's description (approval card, loop detection). */
    element?: string;
};
export type TypeCommand = Risky & { type: "agent:type"; text: string; pressEnter: boolean };
export type FillCommand = Risky & { type: "agent:fill"; label: string; text: string; pressEnter: boolean; element: string };
export type SelectCommand = Risky & { type: "agent:select"; label: string; option: string; element: string };
export type KeypressCommand = Risky & { type: "agent:keypress"; key: string };
export type NavigateCommand = Risky & { type: "agent:navigate"; url: string; newTab: boolean };
/** x/y and the deltas are surface pixels; deltas use Electron's mouseWheel convention (positive = up/left). */
export type ScrollCommand = { type: "agent:scroll"; x: number; y: number; deltaX: number; deltaY: number; element?: string };
export type WaitCommand = { type: "agent:wait"; seconds: number };
/** `tab` is the 1-based number from the agent's "Open tabs" list. */
export type CloseTabCommand = { type: "agent:close_tab"; tab: number };

/** Page actions: they pass the approval gate and run in the executor, then the page is left to settle. */
export type ActionCommand =
    | ClickCommand | TypeCommand | FillCommand | SelectCommand
    | KeypressCommand | NavigateCommand | ScrollCommand | WaitCommand | CloseTabCommand;

export type NotesMode = "append" | "replace" | "edit";
export type WriteNotesCommand = { type: "agent:write_notes"; text: string; mode: NotesMode; find?: string };
export type ReadPageCommand = { type: "agent:read_page"; maxWords?: number; wholePage: boolean };
/** How the agent sees the page from its next step on (replaces request_screenshot + set_mode, PLAN.md 2.5). */
export type ViewMode = "text" | "screenshot_once" | "screenshot_always";
export type ViewCommand = { type: "agent:view"; mode: ViewMode };
export type RequestTakeoverCommand = { type: "agent:request_takeover"; reason: string };
/** The agent's checklist, written whole each time (PLAN.md 2.4). */
export type PlanCommand = { type: "agent:plan"; items: { text: string; done: boolean }[] };

/** Meta tools: no page action, no approval gate, no settle wait; they run at once. */
export type MetaCommand =
    | WriteNotesCommand | ReadPageCommand | PlanCommand
    | ViewCommand | RequestTakeoverCommand;

export type FinalAnswerCommand = { type: "agent:final_answer"; text: string };
export type WarnCommand = { type: "agent:warn"; message: string };

/** End tools: they finish the current task or the run (handled by the loop). */
export type EndCommand = FinalAnswerCommand | WarnCommand;

export type ToolCommand = ActionCommand | MetaCommand | EndCommand;

export type ToolKind = "action" | "meta" | "end";
export type CommandOfKind = { action: ActionCommand; meta: MetaCommand; end: EndCommand };
