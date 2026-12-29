// The chat model's `run_browser_task` tool (PLAN.md 2.2): "is this a task?" is the chat model's
// own decision, made by calling this tool, instead of a separate classifier and a "Switch to
// Agent" popup after the model said it can't act. Calling it hands the task to the browser
// agent in the same conversation and ends the chat turn; the agent reports back from there.
import type { ChatTool, ChatToolOutcome } from "./chatTools";
import type { ChatToolContext } from "./chatReadPage";

const MAX_TASK_CHARS = 4000;

export const runBrowserTaskTool: ChatTool<ChatToolContext> = {
    definition: {
        type: "function",
        function: {
            name: "run_browser_task",
            description:
                "Hands a task to Indus's browser agent, which acts in the user's browser: opens sites, clicks, types, fills forms, " +
                "searches and completes multi-step tasks. Call it when the user wants something done in the browser rather than " +
                "answered. The agent takes over this conversation and reports back to the user; your turn ends with this call.",
            parameters: {
                type: "object",
                properties: {
                    task: {
                        type: "string",
                        description: "The task for the agent, complete on its own: what to do, where, and the details the user gave earlier in the conversation.",
                    },
                },
                required: ["task"],
                additionalProperties: false,
            },
        },
    },
    async run(args, ctx): Promise<string | ChatToolOutcome> {
        const task = typeof args.task === "string" ? args.task.trim().slice(0, MAX_TASK_CHARS) : "";
        if (!task) return "Error: give the task to run as `task`.";
        if (!ctx.startBrowserTask) return "The browser agent isn't available here (for example in a private window). Tell the user it can't act from this window.";
        return { content: ctx.startBrowserTask(task), endTurn: true };
    },
};
