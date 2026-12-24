/**
 * Tool registry (PLAN.md 3.3): one definition per tool. The JSON schema sent to the
 * model and the parser that reads its reply both come from the same zod schema, so
 * they can't drift apart. Invalid arguments become a tool result for the model.
 *
 * Adding a tool: write its command type in commands.ts, define it with `defineTool`
 * (name, model-facing description, zod schema, kind, toCommand), list it in the
 * label and/or grid tool list, and handle its command: page actions in the executor
 * (executor.ts, behind the approval gate), meta tools in the agent's meta handlers.
 */
import { z } from "zod";
import type { CommandOfKind, EndCommand, MetaCommand, ActionCommand, ToolKind } from "./commands";

/** The parts of a labelled element (elementLabeler's LabeledElement) that tools use. */
export type LabelTarget = {
    label: string;
    /** A point inside the element that passed the hit-test at extraction time (surface pixels). */
    cx: number;
    cy: number;
    description: string;
};

/** What a tool's arguments are read against: the latest observation. */
export type ParseContext = {
    /** Label mode: the elements of the latest observation (labels are looked up here). */
    elements: readonly LabelTarget[];
    /** Size of the page surface element positions are in (CSS pixels). */
    winW: number;
    winH: number;
    /** Grid mode: size of the screenshot the grid was drawn on. */
    ssW: number;
    ssH: number;
};

/** A well-formed call that can't be carried out (e.g. its label isn't on screen). Shown to the model as the step's result. */
export type ToolFailure = { failed: string };

export type ParsedCommand =
    | { kind: "action"; command: ActionCommand }
    | { kind: "meta"; command: MetaCommand }
    | { kind: "end"; command: EndCommand };

type ArgsOutcome =
    | { ok: true; call: ParsedCommand }
    | { ok: false; invalid: string }
    | { ok: false; failed: string };

/** What `defineTool` takes: the model-facing parts plus the step from validated arguments to a command. */
export type ToolSpec<K extends ToolKind, S extends z.ZodObject> = {
    name: string;
    /** Shown to the model. */
    description: string;
    /** action: page action (approval gate, executor, settle wait); meta: instant side effect; end: finishes the task / run. */
    kind: K;
    /** Arguments. Field descriptions are shown to the model. */
    schema: S;
    /** Builds the command from validated arguments. May throw (the message goes back to the model). */
    toCommand(args: z.output<S>, ctx: ParseContext): CommandOfKind[K] | ToolFailure;
};

/** A registered tool, with its argument types erased so tools of all kinds share one list. */
export type ToolDefinition = {
    readonly name: string;
    readonly description: string;
    readonly kind: ToolKind;
    readonly schema: z.ZodObject;
    /** Validates `args` against the schema, then builds the command. */
    parseArgs(args: Record<string, unknown>, ctx: ParseContext): ArgsOutcome;
};

function isFailure(value: object): value is ToolFailure {
    return typeof (value as { failed?: unknown }).failed === "string";
}

export function defineTool<K extends ToolKind, S extends z.ZodObject>(spec: ToolSpec<K, S>): ToolDefinition {
    return {
        name: spec.name,
        description: spec.description,
        kind: spec.kind,
        schema: spec.schema,
        parseArgs(args, ctx) {
            const parsed = spec.schema.safeParse(args);
            if (!parsed.success) return { ok: false, invalid: formatIssues(parsed.error.issues) };
            const command = spec.toCommand(parsed.data, ctx);
            if (isFailure(command)) return { ok: false, failed: command.failed };
            // `kind` and the command's type come from the same spec (K), which TS can't correlate here.
            return { ok: true, call: { kind: spec.kind, command } as ParsedCommand };
        },
    };
}

/** "label: missing (required); click_count: Invalid input: expected number, received string" */
export function formatIssues(issues: z.ZodError["issues"]): string {
    return issues.map(issue => {
        const path = issue.path.map(String).join(".") || "arguments";
        const missing = issue.code === "invalid_type" && /received undefined$/.test(issue.message);
        return `${path}: ${missing ? "missing (required)" : issue.message}`;
    }).join("; ");
}

/** The `parameters` JSON schema for one tool, as OpenAI / OpenRouter function calling expects it. */
export type ParametersSchema = { type: "object"; properties: Record<string, unknown>; required: string[] };
export type FunctionToolSpec = { type: "function"; function: { name: string; description: string; parameters: ParametersSchema } };

const SAFE_INT_BOUNDS = new Set([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]);

/** Drops what zod adds that the old hand-written schemas didn't have and some providers reject. */
function cleanJsonSchema(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(cleanJsonSchema);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
        if (key === "$schema" || key === "additionalProperties") continue;
        // z.int() adds the safe-integer range as minimum / maximum: noise for the model.
        if ((key === "minimum" || key === "maximum") && typeof value === "number" && SAFE_INT_BOUNDS.has(value)) continue;
        out[key] = cleanJsonSchema(value);
    }
    return out;
}

/** JSON schema for a tool's arguments, derived from its zod schema (input side: defaults and optionals are not required). */
export function parametersSchema(schema: z.ZodObject): ParametersSchema {
    const json = cleanJsonSchema(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })) as Partial<ParametersSchema>;
    return { type: "object", properties: json.properties ?? {}, required: json.required ?? [] };
}

export function toFunctionSpec(tool: ToolDefinition): FunctionToolSpec {
    return { type: "function", function: { name: tool.name, description: tool.description, parameters: parametersSchema(tool.schema) } };
}

/** A tool call as the LLM client reads it from a reply. */
export type RawToolCall = { name: string; arguments?: unknown };

export type CallOutcome =
    /** A valid call: run it. `args` are the model's raw arguments (for the step log and inline note). */
    | { status: "ok"; tool: ToolDefinition; args: Record<string, unknown>; call: ParsedCommand }
    /** A valid call that can't be carried out (label not on screen). Shown as the step's result; not a model mistake. */
    | { status: "failed"; tool: ToolDefinition; args: Record<string, unknown>; message: string }
    /** An unusable reply: no tool call, arguments that aren't a JSON object, an unknown tool, invalid arguments. Counted towards the mistake cap. */
    | { status: "mistake"; toolName?: string; message: string };

export type ToolRegistry = {
    readonly tools: readonly ToolDefinition[];
    get(name: string): ToolDefinition | undefined;
    /** The `tools` array of an agent request, derived once from the zod schemas. */
    readonly specs: readonly FunctionToolSpec[];
    /** Reads one tool call of a reply (a reply may have several; each is read on its own). `reply` is the reply's text, quoted back when there's no call. */
    parseCall(call: RawToolCall | null, reply: string, ctx: ParseContext): CallOutcome;
};

export function createToolRegistry(tools: readonly ToolDefinition[]): ToolRegistry {
    const byName = new Map<string, ToolDefinition>();
    for (const tool of tools) {
        if (byName.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
        byName.set(tool.name, tool);
    }
    const specs = tools.map(toFunctionSpec);

    return {
        tools,
        specs,
        get: name => byName.get(name),
        parseCall(call, reply, ctx) {
            if (!call) {
                return { status: "mistake", message: `failed: your reply had no tool call${reply ? ` (you wrote: ${JSON.stringify(reply.slice(0, 200))})` : ""}. Every reply must contain at least one tool call.` };
            }
            let args: unknown = {};
            try {
                if (call.arguments) args = typeof call.arguments === "string" ? JSON.parse(call.arguments) : call.arguments;
                if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("arguments must be a JSON object");
            } catch (error) {
                return { status: "mistake", toolName: call.name, message: `failed: the arguments of ${call.name} were not valid JSON (${error instanceof Error ? error.message : String(error)}). Send the call again with a valid JSON object.` };
            }
            const rawArgs = args as Record<string, unknown>;
            const tool = byName.get(call.name);
            if (!tool) {
                return { status: "mistake", toolName: call.name, message: `failed: there is no tool named ${JSON.stringify(call.name)}. Use one of the tools you were given.` };
            }
            let outcome: ArgsOutcome;
            try {
                outcome = tool.parseArgs(rawArgs, ctx);
            } catch (error) {
                return { status: "mistake", toolName: call.name, message: `failed: ${error instanceof Error ? error.message : String(error)}` };
            }
            if (outcome.ok) return { status: "ok", tool, args: rawArgs, call: outcome.call };
            if ("invalid" in outcome) {
                return { status: "mistake", toolName: call.name, message: `failed: invalid arguments for ${call.name} (${outcome.invalid}). Send the call again with corrected arguments.` };
            }
            return { status: "failed", tool, args: rawArgs, message: outcome.failed };
        },
    };
}
