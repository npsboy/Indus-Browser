import { test } from "node:test";
import assert from "node:assert/strict";
import {
    GRID_MODE_REGISTRY, LABEL_MODE_REGISTRY,
    type CallOutcome, type ParseContext, type ToolCommand, type ToolRegistry,
} from "../tools";

const elements = [
    { label: "12", cx: 100, cy: 200, description: `button "Search"` },
    { label: "3", cx: 10, cy: 20, description: `input[type=text] "Query"` },
];
const ctx: ParseContext = { elements, winW: 1000, winH: 800, ssW: 1200, ssH: 960 };

function call(registry: ToolRegistry, name: string, args: unknown): CallOutcome {
    return registry.parseCall({ name, arguments: typeof args === "string" ? args : JSON.stringify(args) }, "", ctx);
}

/** The command of a valid call; fails the test otherwise. */
function commandOf(registry: ToolRegistry, name: string, args: unknown): ToolCommand {
    const outcome = call(registry, name, args);
    assert.equal(outcome.status, "ok", outcome.status === "ok" ? "" : outcome.message);
    if (outcome.status !== "ok") throw new Error("unreachable");
    return outcome.call.command;
}

const label = (name: string, args: unknown) => commandOf(LABEL_MODE_REGISTRY, name, args);
const grid = (name: string, args: unknown) => commandOf(GRID_MODE_REGISTRY, name, args);

function mistake(registry: ToolRegistry, name: string, args: unknown): string {
    const outcome = call(registry, name, args);
    assert.equal(outcome.status, "mistake", JSON.stringify(outcome));
    if (outcome.status !== "mistake") throw new Error("unreachable");
    return outcome.message;
}

// ── JSON schema generation ────────────────────────────────────────────────────

const LABEL_TOOL_NAMES = [
    "click", "type", "fill", "select_option", "view", "keypress", "navigate",
    "close_tab", "scroll", "wait", "request_takeover", "warn", "write_notes", "plan", "read_page", "final_answer",
];
const GRID_TOOL_NAMES = [
    "click", "type", "keypress", "navigate", "close_tab", "scroll", "wait", "request_takeover", "warn",
    "write_notes", "plan", "read_page", "final_answer",
];

function walk(node: unknown, visit: (key: string, value: unknown) => void): void {
    if (Array.isArray(node)) return node.forEach(n => walk(n, visit));
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
        visit(key, value);
        walk(value, visit);
    }
}

for (const [mode, registry, names] of [["label", LABEL_MODE_REGISTRY, LABEL_TOOL_NAMES], ["grid", GRID_MODE_REGISTRY, GRID_TOOL_NAMES]] as const) {
    test(`${mode} mode: the model gets the tools in the expected order`, () => {
        assert.deepEqual(registry.specs.map(s => s.function.name), names);
    });

    test(`${mode} mode: every tool spec is an OpenAI-style function with an object schema`, () => {
        for (const spec of registry.specs) {
            const { name, description, parameters } = spec.function;
            assert.equal(spec.type, "function");
            assert.ok(description.length > 10, `${name}: description`);
            assert.equal(parameters.type, "object", name);
            assert.equal(typeof parameters.properties, "object", name);
            assert.ok(Array.isArray(parameters.required), `${name}: required`);
            for (const key of parameters.required) assert.ok(key in parameters.properties, `${name}: required ${key} is a property`);
            for (const [key, prop] of Object.entries(parameters.properties)) {
                const p = prop as { type?: unknown; description?: unknown };
                assert.equal(typeof p.description, "string", `${name}.${key}: description`);
                assert.ok(["string", "number", "integer", "boolean", "array"].includes(String(p.type)), `${name}.${key}: type ${String(p.type)}`);
            }
            walk(parameters, (key, value) => {
                assert.notEqual(key, "$schema", `${name}: no $schema`);
                assert.notEqual(key, "additionalProperties", `${name}: no additionalProperties`);
                if (key === "minimum" || key === "maximum") assert.ok(Math.abs(Number(value)) < Number.MAX_SAFE_INTEGER, `${name}: no safe-integer bounds`);
            });
        }
    });
}

function paramsOf(registry: ToolRegistry, name: string) {
    const spec = registry.specs.find(s => s.function.name === name);
    assert.ok(spec, name);
    return spec.function.parameters;
}

test("label mode schemas: required fields and types match the tools' contract", () => {
    const click = paramsOf(LABEL_MODE_REGISTRY, "click");
    assert.deepEqual(click.required, ["label"]);
    assert.deepEqual(Object.keys(click.properties), ["label", "click_count", "note", "risk", "reason"]);
    assert.equal((click.properties.click_count as { type: string }).type, "integer");
    assert.equal((click.properties.risk as { type: string }).type, "boolean");
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "fill").required, ["label", "text"]);
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "select_option").required, ["label", "option"]);
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "scroll").required, ["direction"]);
    assert.deepEqual((paramsOf(LABEL_MODE_REGISTRY, "scroll").properties.direction as { enum: string[] }).enum, ["up", "down", "left", "right"]);
    assert.deepEqual((paramsOf(LABEL_MODE_REGISTRY, "view").properties.mode as { enum: string[] }).enum, ["text", "screenshot_once", "screenshot_always"]);
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "view").required, ["mode"]);
    assert.deepEqual((paramsOf(LABEL_MODE_REGISTRY, "write_notes").properties.mode as { enum: string[] }).enum, ["append", "replace", "edit"]);
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "write_notes").required, ["text"]);
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "read_page").required, []);
    assert.equal((paramsOf(LABEL_MODE_REGISTRY, "read_page").properties.max_words as { type: string }).type, "integer");
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "wait").required, ["seconds"]);
    assert.deepEqual(paramsOf(LABEL_MODE_REGISTRY, "final_answer").required, ["answer"]);
    // Scroll and wait don't change anything worth approving, so they carry no risk flag.
    assert.ok(!("risk" in paramsOf(LABEL_MODE_REGISTRY, "scroll").properties));
    assert.ok(!("risk" in paramsOf(LABEL_MODE_REGISTRY, "wait").properties));
});

test("grid mode schemas keep their text-typed coordinates", () => {
    const click = paramsOf(GRID_MODE_REGISTRY, "click");
    assert.deepEqual(click.required, ["x", "y"]);
    for (const key of ["x", "y", "click_count"]) assert.equal((click.properties[key] as { type: string }).type, "string");
    assert.deepEqual(paramsOf(GRID_MODE_REGISTRY, "scroll").required, ["x", "y", "delta_y"]);
});

test("the modes word shared tools differently but give them the same shape", () => {
    const labelWarn = LABEL_MODE_REGISTRY.specs.find(s => s.function.name === "warn")!;
    const gridWarn = GRID_MODE_REGISTRY.specs.find(s => s.function.name === "warn")!;
    assert.notEqual(labelWarn.function.description, gridWarn.function.description);
    assert.deepEqual(labelWarn.function.parameters.required, gridWarn.function.parameters.required);
    assert.deepEqual(LABEL_MODE_REGISTRY.get("keypress")!.description, GRID_MODE_REGISTRY.get("keypress")!.description);
});

// ── Reading a reply ───────────────────────────────────────────────────────────

test("no tool call, bad JSON, non-object arguments and unknown tools are mistakes with a message for the model", () => {
    const none = LABEL_MODE_REGISTRY.parseCall(null, "I can't do that", ctx);
    assert.equal(none.status, "mistake");
    assert.match(none.status === "mistake" ? none.message : "", /no tool call \(you wrote: "I can't do that"\)/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "click", "{label: 12"), /arguments of click were not valid JSON/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "click", "[1, 2]"), /arguments must be a JSON object/);
    const unknown = mistake(LABEL_MODE_REGISTRY, "teleport", {});
    assert.match(unknown, /there is no tool named "teleport"/);
    const unknownOutcome = call(LABEL_MODE_REGISTRY, "teleport", {});
    assert.equal(unknownOutcome.status === "mistake" ? unknownOutcome.toolName : null, "teleport");
});

test("arguments may come as an object, or be left out for tools without required fields", () => {
    const outcome = LABEL_MODE_REGISTRY.parseCall({ name: "click", arguments: { label: "12" } }, "", ctx);
    assert.equal(outcome.status, "ok");
    assert.equal(LABEL_MODE_REGISTRY.parseCall({ name: "read_page", arguments: "" }, "", ctx).status, "ok");
    assert.equal(LABEL_MODE_REGISTRY.parseCall({ name: "read_page" }, "", ctx).status, "ok");
});

test("invalid arguments are mistakes that name the field", () => {
    assert.match(mistake(LABEL_MODE_REGISTRY, "click", {}), /invalid arguments for click \(label: missing \(required\)\)/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "click", { label: "12", click_count: "twice" }), /click_count:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "type", { press_enter: true }), /text: missing \(required\)/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "type", { text: "hi", press_enter: "maybe" }), /press_enter:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "fill", { label: "3" }), /text: missing/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "scroll", { direction: "sideways" }), /direction:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "view", { mode: "xray" }), /mode:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "view", {}), /invalid arguments for view \(mode:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "write_notes", { text: "x", mode: "prepend" }), /mode:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "wait", {}), /seconds: missing/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "read_page", { max_words: 2.5 }), /max_words:/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "final_answer", {}), /answer: missing/);
    assert.match(mistake(LABEL_MODE_REGISTRY, "click", { label: "12", reason: { a: 1 } }), /reason:/);
});

test("a label that isn't on screen is a failed step, not a mistake", () => {
    for (const [name, args] of [
        ["click", { label: "99" }],
        ["fill", { label: 99, text: "x" }],
        ["select_option", { label: "99", option: "A" }],
        ["scroll", { direction: "down", label: "99" }],
    ] as const) {
        const outcome = call(LABEL_MODE_REGISTRY, name, args);
        assert.equal(outcome.status, "failed", name);
        assert.equal(outcome.status === "failed" ? outcome.message : "", `failed: no element with label "99" on the current screen`);
        assert.equal(outcome.status === "failed" ? outcome.tool.name : "", name);
    }
});

test("raw arguments come back unchanged for the step log and the inline note", () => {
    const outcome = call(LABEL_MODE_REGISTRY, "click", { label: 12, note: "saw a search box", extra: true });
    assert.equal(outcome.status, "ok");
    assert.deepEqual(outcome.status === "ok" ? outcome.args : null, { label: 12, note: "saw a search box", extra: true });
});

// ── Label mode commands (including the coercions models rely on) ──────────────

test("click: labels as strings, numbers or [n]; click_count coerced and clamped", () => {
    const expected = { type: "agent:click", label: "12", x: 100, y: 200, clickCount: 1, element: `button "Search"` };
    assert.deepEqual(label("click", { label: "12" }), expected);
    assert.deepEqual(label("click", { label: 12 }), expected);
    assert.deepEqual(label("click", { label: "[12]" }), expected);
    assert.deepEqual(label("click", { label: " 12 ", click_count: null }), expected);
    assert.equal((label("click", { label: "12", click_count: "2" }) as { clickCount: number }).clickCount, 2);
    assert.equal((label("click", { label: "12", click_count: 5 }) as { clickCount: number }).clickCount, 3);
    assert.equal((label("click", { label: "12", click_count: 0 }) as { clickCount: number }).clickCount, 1);
});

test("risk flag: booleans and the gate's words; left out means no flag", () => {
    assert.equal((label("click", { label: "12", risk: true }) as { risk?: boolean }).risk, true);
    assert.equal((label("click", { label: "12", risk: "high" }) as { risk?: boolean }).risk, true);
    assert.equal((label("click", { label: "12", risk: "true" }) as { risk?: boolean }).risk, true);
    assert.equal((label("click", { label: "12", risk: "low" }) as { risk?: boolean }).risk, false);
    assert.equal((label("click", { label: "12", risk: "none" }) as { risk?: boolean }).risk, false);
    assert.ok(!("risk" in label("click", { label: "12" })));
    assert.ok(!("risk" in label("click", { label: "12", risk: null })));
});

test("type: press_enter accepts true / \"true\"; numbers become text", () => {
    assert.deepEqual(label("type", { text: "hello" }), { type: "agent:type", text: "hello", pressEnter: false });
    assert.deepEqual(label("type", { text: "hello", press_enter: "true" }), { type: "agent:type", text: "hello", pressEnter: true });
    assert.deepEqual(label("type", { text: "hello", press_enter: true }), { type: "agent:type", text: "hello", pressEnter: true });
    assert.deepEqual(label("type", { text: "hello", press_enter: "false" }), { type: "agent:type", text: "hello", pressEnter: false });
    assert.deepEqual(label("type", { text: 42 }), { type: "agent:type", text: "42", pressEnter: false });
});

test("fill and select_option resolve the label to the element", () => {
    assert.deepEqual(label("fill", { label: "3", text: "shoes", press_enter: "true" }),
        { type: "agent:fill", label: "3", text: "shoes", pressEnter: true, element: `input[type=text] "Query"` });
    assert.deepEqual(label("fill", { label: "3", text: "" }),
        { type: "agent:fill", label: "3", text: "", pressEnter: false, element: `input[type=text] "Query"` });
    assert.deepEqual(label("select_option", { label: 12, option: "Large" }),
        { type: "agent:select", label: "12", option: "Large", element: `button "Search"` });
});

test("navigate: a new tab unless new_tab is false", () => {
    assert.deepEqual(label("navigate", { url: "https://example.com" }), { type: "agent:navigate", url: "https://example.com", newTab: true });
    assert.deepEqual(label("navigate", { url: "back", new_tab: false }), { type: "agent:navigate", url: "back", newTab: false });
    assert.deepEqual(label("navigate", { url: "x", new_tab: "false" }), { type: "agent:navigate", url: "x", newTab: false });
});

test("close_tab: the tab number from the Open tabs list", () => {
    assert.deepEqual(label("close_tab", { tab: 3 }), { type: "agent:close_tab", tab: 3 });
    assert.deepEqual(label("close_tab", { tab: "2" }), { type: "agent:close_tab", tab: 2 });
});

test("scroll: direction and amount become wheel deltas (Electron convention: positive = up/left)", () => {
    assert.deepEqual(label("scroll", { direction: "down" }), { type: "agent:scroll", x: 500, y: 400, deltaX: 0, deltaY: -600 });
    assert.deepEqual(label("scroll", { direction: " UP ", amount: "0.5" }), { type: "agent:scroll", x: 500, y: 400, deltaX: 0, deltaY: 400 });
    assert.deepEqual(label("scroll", { direction: "right", amount: 1 }), { type: "agent:scroll", x: 500, y: 400, deltaX: -1000, deltaY: 0 });
    assert.deepEqual(label("scroll", { direction: "left", amount: 1, label: "" }), { type: "agent:scroll", x: 500, y: 400, deltaX: 1000, deltaY: 0 });
    assert.deepEqual(label("scroll", { direction: "down", label: "3" }),
        { type: "agent:scroll", x: 10, y: 20, deltaX: 0, deltaY: -600, element: `input[type=text] "Query"` });
});

test("wait, keypress and the meta / end tools", () => {
    assert.deepEqual(label("wait", { seconds: "5" }), { type: "agent:wait", seconds: 5 });
    // Range checks stay with the executor (it reports "failed: seconds must be ..." / caps at 30).
    assert.deepEqual(label("wait", { seconds: -1 }), { type: "agent:wait", seconds: -1 });
    assert.deepEqual(label("keypress", { key: "Enter" }), { type: "agent:keypress", key: "Enter" });
    assert.deepEqual(label("write_notes", { text: "found it" }), { type: "agent:write_notes", text: "found it", mode: "append" });
    assert.deepEqual(label("write_notes", { text: "[x] 1.", mode: "EDIT", find: "[ ] 1." }), { type: "agent:write_notes", text: "[x] 1.", mode: "edit", find: "[ ] 1." });
    assert.deepEqual(label("plan", { items: [{ text: "Find it", done: true }, { text: "Buy it" }] }), { type: "agent:plan", items: [{ text: "Find it", done: true }, { text: "Buy it", done: false }] });
    // Loose forms: "[x] …" strings, "true" strings, numbers as text.
    assert.deepEqual(label("plan", { items: ["[x] 1. Find it", "Buy it", { text: 3, done: "true" }] }), { type: "agent:plan", items: [{ text: "Find it", done: true }, { text: "Buy it", done: false }, { text: "3", done: true }] });
    assert.deepEqual(label("plan", { items: [] }), { type: "agent:plan", items: [] });
    assert.deepEqual(label("read_page", {}), { type: "agent:read_page", wholePage: false });
    assert.deepEqual(label("read_page", { max_words: "300", whole_page: "true" }), { type: "agent:read_page", maxWords: 300, wholePage: true });
    assert.deepEqual(label("view", { mode: "text" }), { type: "agent:view", mode: "text" });
    assert.deepEqual(label("view", { mode: "screenshot_once" }), { type: "agent:view", mode: "screenshot_once" });
    assert.deepEqual(label("view", { mode: " Screenshot_Always " }), { type: "agent:view", mode: "screenshot_always" });
    // Loose spellings and the old set_mode names still work.
    assert.deepEqual(label("view", { mode: "screenshot once" }), { type: "agent:view", mode: "screenshot_once" });
    assert.deepEqual(label("view", { mode: "Screenshot-Always" }), { type: "agent:view", mode: "screenshot_always" });
    assert.deepEqual(label("view", { mode: "visual" }), { type: "agent:view", mode: "screenshot_always" });
    assert.deepEqual(label("view", { mode: "dom" }), { type: "agent:view", mode: "text" });
    assert.deepEqual(label("request_takeover", { reason: "  " }), { type: "agent:request_takeover", reason: "Please complete this step yourself." });
    assert.deepEqual(label("request_takeover", { reason: "Sign in" }), { type: "agent:request_takeover", reason: "Sign in" });
    assert.deepEqual(label("warn", { message: "Payment next" }), { type: "agent:warn", message: "Payment next" });
    assert.deepEqual(label("final_answer", { answer: "Done." }), { type: "agent:final_answer", text: "Done." });
});

test("each tool's kind decides how the loop runs it", () => {
    const kinds = Object.fromEntries(LABEL_MODE_REGISTRY.tools.map(t => [t.name, t.kind]));
    assert.deepEqual(kinds, {
        click: "action", type: "action", fill: "action", select_option: "action", keypress: "action",
        navigate: "action", close_tab: "action", scroll: "action", wait: "action",
        view: "meta", request_takeover: "meta", write_notes: "meta", plan: "meta", read_page: "meta",
        warn: "end", final_answer: "end",
    });
    const outcome = call(LABEL_MODE_REGISTRY, "write_notes", { text: "x" });
    assert.equal(outcome.status === "ok" ? outcome.call.kind : null, "meta");
});

// ── Grid mode ────────────────────────────────────────────────────────────────

test("grid click: grid labels or numeric screenshot pixels, scaled to the page", () => {
    // "c12" → index 2*10 + 11 = 31 → 31 * 1200 * 0.015 = 558 px in the screenshot → 465 on the page.
    assert.deepEqual(grid("click", { x: "c12", y: "a1" }), { type: "agent:click", x: 465, y: 0, clickCount: 1 });
    assert.deepEqual(grid("click", { x: "600", y: 480, click_count: "2" }), { type: "agent:click", x: 500, y: 400, clickCount: 2 });
    assert.match(mistake(GRID_MODE_REGISTRY, "click", { x: "zz", y: "a1" }), /Invalid grid label: "zz"/);
});

test("grid scroll: row / column counts become wheel deltas", () => {
    assert.deepEqual(grid("scroll", { x: "600", y: "480", delta_y: "10" }), { type: "agent:scroll", x: 500, y: 400, deltaX: -0, deltaY: -120 });
    assert.match(mistake(GRID_MODE_REGISTRY, "scroll", { x: "600", y: "480", delta_y: "lots" }), /delta_y/);
});

test("grid mode has no label-only tools", () => {
    for (const name of ["fill", "select_option", "view", "set_mode", "request_screenshot"]) {
        assert.match(mistake(GRID_MODE_REGISTRY, name, {}), /there is no tool named/);
    }
});

// ── Narration (PLAN.md 2.11): no per-call explanation; `reason` only where `risk` is ──────────

for (const [mode, registry] of [["label", LABEL_MODE_REGISTRY], ["grid", GRID_MODE_REGISTRY]] as const) {
    test(`${mode} mode: no tool takes an explanation; reason sits next to risk on the gated actions only`, () => {
        for (const spec of registry.specs) {
            const props = spec.function.parameters.properties;
            assert.ok(!("explanation" in props), `${spec.function.name}: no explanation`);
            assert.equal("reason" in props && spec.function.name !== "request_takeover", "risk" in props, `${spec.function.name}: reason iff risk`);
        }
        assert.ok(registry.specs.some(s => "reason" in s.function.parameters.properties));
    });
}

test("an old-style explanation argument is ignored; reason travels on the command", () => {
    const plain = label("click", { label: "12", explanation: "Clicking search" }) as { reason?: string };
    assert.equal(plain.reason, undefined);
    const gated = label("click", { label: "12", risk: true, reason: "  You asked me to order.  " }) as { risk?: boolean; reason?: string };
    assert.equal(gated.risk, true);
    assert.equal(gated.reason, "You asked me to order.");
    assert.equal((grid("navigate", { url: "http://a", risk: true, reason: "r" }) as { reason?: string }).reason, "r");
});
