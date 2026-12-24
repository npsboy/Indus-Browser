#!/usr/bin/env node
// Benchmark runner: `npm run eval -- [--smoke] [--only id1,id2] [--label text] [--max-cost 2] [--force]`
//
// Builds the app, starts the local test-site server (eval/server.js), starts the renderer's Vite
// dev server if :5173 isn't already up, launches Electron in eval mode (src/evalMode.ts) which
// runs every task through the real agent, then writes eval/results/<timestamp>_<label>.json,
// updates the spend ledger (eval/results/spend.json) and prints a comparison with the previous
// results file. Only processes this script started are stopped at the end.
//
// See eval/README.md.

const { spawn, spawnSync, execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { startServer, DEFAULT_PORT } = require("./server");

const ROOT = path.join(__dirname, "..");
const TASKS_DIR = path.join(__dirname, "tasks");
const RESULTS_DIR = path.join(__dirname, "results");
const LOGS_DIR = path.join(RESULTS_DIR, "logs");
const LEDGER = path.join(RESULTS_DIR, "spend.json");
const USER_DATA = path.join(__dirname, ".userdata");
const RENDERER_URL = "http://localhost:5173";

/** Total budget for ALL benchmark runs of the project (OpenRouter is prepaid, < $10 left). */
// The account had ~$2.50 left on 2026-12-24; the user allowed ~$1.00 more for benchmarks after the Phase 2 run (ledger then ~$0.90).
const LEDGER_LIMIT_USD = 1.9;

// ---- args ------------------------------------------------------------------
function parseArgs(argv) {
    const args = { smoke: false, only: null, label: "", maxCost: 2, force: false, timeout: 240, port: DEFAULT_PORT, build: true, allowStaleBuild: false, list: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => argv[++i];
        if (a === "--smoke") args.smoke = true;
        else if (a === "--only") args.only = next().split(",").map((s) => s.trim()).filter(Boolean);
        else if (a === "--label") args.label = next();
        else if (a === "--max-cost") args.maxCost = Number(next());
        else if (a === "--force") args.force = true;
        else if (a === "--timeout") args.timeout = Number(next());
        else if (a === "--port") args.port = Number(next());
        else if (a === "--no-build") args.build = false;
        else if (a === "--allow-stale-build") args.allowStaleBuild = true;
        else if (a === "--list") args.list = true;
        else if (a === "--help" || a === "-h") { console.log(fs.readFileSync(__filename, "utf-8").split("\n").slice(1, 9).join("\n")); process.exit(0); }
        else { console.error(`Unknown argument: ${a}`); process.exit(2); }
    }
    if (!Number.isFinite(args.maxCost) || args.maxCost <= 0) { console.error("--max-cost must be a positive number"); process.exit(2); }
    return args;
}

// ---- helpers ---------------------------------------------------------------
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return fallback; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (x) => (x === null || x === undefined || Number.isNaN(x) ? "-" : `${(x * 100).toFixed(0)}%`);
const usd = (x) => (x === null || x === undefined ? "-" : `$${x.toFixed(4)}`);

function isUp(url) {
    return new Promise((resolve) => {
        const req = http.get(url, (res) => { res.resume(); resolve(true); });
        req.on("error", () => resolve(false));
        req.setTimeout(2000, () => { req.destroy(); resolve(false); });
    });
}

function killTree(child) {
    if (!child || child.exitCode !== null) return;
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGTERM");
}

function loadTasks(args) {
    const files = fs.readdirSync(TASKS_DIR).filter((f) => f.endsWith(".json")).sort();
    let tasks = files.map((f) => readJson(path.join(TASKS_DIR, f), null)).filter(Boolean);
    if (args.only) {
        const unknown = args.only.filter((id) => !tasks.some((t) => t.id === id));
        if (unknown.length) { console.error(`Unknown task id(s): ${unknown.join(", ")}`); process.exit(2); }
        tasks = tasks.filter((t) => args.only.includes(t.id));
    } else if (args.smoke) {
        tasks = tasks.filter((t) => t.smoke);
    }
    return tasks;
}

/** Replaces {{A}} / {{B}} (the two local "sites") everywhere in a task. */
function resolveTask(task, server) {
    const json = JSON.stringify(task).replaceAll("{{A}}", server.siteA).replaceAll("{{B}}", server.siteB);
    return JSON.parse(json);
}

function summarize(results) {
    const tasks = results.tasks || [];
    const ran = tasks.filter((t) => !t.skipped);
    const sum = (f) => ran.reduce((a, t) => a + (f(t) || 0), 0);
    const prompt = sum((t) => t.tokens?.prompt);
    return {
        tasks: tasks.length,
        ran: ran.length,
        passed: ran.filter((t) => t.success).length,
        successRate: ran.length ? ran.filter((t) => t.success).length / ran.length : null,
        avgSteps: ran.length ? sum((t) => t.steps) / ran.length : null,
        promptTokens: prompt,
        completionTokens: sum((t) => t.tokens?.completion),
        cachedTokens: sum((t) => t.tokens?.cached),
        cacheHitRate: prompt ? sum((t) => t.tokens?.cached) / prompt : null,
        costUsd: sum((t) => t.costUsd),
        costEstimated: ran.some((t) => t.costEstimated),
        avgWallSec: ran.length ? sum((t) => t.wallMs) / ran.length / 1000 : null,
        totalWallSec: sum((t) => t.wallMs) / 1000,
        eventLoop: results.eventLoop || null,
    };
}

/** The newest earlier results file that ran at least one of the same tasks. */
function previousResultsFile(exclude, results) {
    if (!fs.existsSync(RESULTS_DIR)) return null;
    const ids = new Set(results.tasks.filter((t) => !t.skipped).map((t) => t.id));
    const files = fs.readdirSync(RESULTS_DIR)
        .filter((f) => /^\d{4}-\d\d-\d\dT.*\.json$/.test(f) && path.join(RESULTS_DIR, f) !== exclude)
        .sort()
        .reverse();
    for (const f of files) {
        const prev = readJson(path.join(RESULTS_DIR, f), null);
        if (prev?.tasks?.some((t) => !t.skipped && ids.has(t.id))) return path.join(RESULTS_DIR, f);
    }
    return null;
}

function printTable(results, prev) {
    const prevById = new Map((prev?.tasks || []).map((t) => [t.id, t]));
    const rows = [["task", "ok", "steps", "tokens(p/c/cached)", "cost", "time", "prev ok", "prev steps", "prev cost", "prev time", "error"]];
    for (const t of results.tasks) {
        const p = prevById.get(t.id);
        rows.push([
            t.id,
            t.skipped ? "skip" : t.success ? "PASS" : "FAIL",
            t.skipped ? "-" : String(t.steps),
            t.skipped ? "-" : `${t.tokens.prompt}/${t.tokens.completion}/${t.tokens.cached}`,
            t.skipped ? "-" : usd(t.costUsd),
            t.skipped ? "-" : `${(t.wallMs / 1000).toFixed(0)}s`,
            p ? (p.skipped ? "skip" : p.success ? "PASS" : "FAIL") : "",
            p && !p.skipped ? String(p.steps) : "",
            p && !p.skipped ? usd(p.costUsd) : "",
            p && !p.skipped ? `${(p.wallMs / 1000).toFixed(0)}s` : "",
            (t.error || "").slice(0, 50),
        ]);
    }
    const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    for (const [i, r] of rows.entries()) {
        console.log(r.map((c, j) => c.padEnd(widths[j])).join("  "));
        if (i === 0) console.log(widths.map((w) => "-".repeat(w)).join("  "));
    }
}

function printSummary(label, s) {
    const el = s.eventLoop;
    console.log(`${label.padEnd(10)} pass ${s.passed}/${s.ran} (${pct(s.successRate)})  avg steps ${s.avgSteps?.toFixed(1) ?? "-"}  ` +
        `tokens p=${s.promptTokens} c=${s.completionTokens} cached=${s.cachedTokens} (cache hit ${pct(s.cacheHitRate)})  ` +
        `cost ${usd(s.costUsd)}${s.costEstimated ? " (partly estimated)" : ""}  avg time ${s.avgWallSec?.toFixed(0) ?? "-"}s  ` +
        `event loop p50/p99/max ${el ? `${el.p50Ms}/${el.p99Ms}/${el.maxMs}ms` : "-"}`);
}

/** The previous run, restricted to the tasks this run also ran (so the numbers compare like with like). */
function sameTasks(prev, results) {
    if (!prev) return null;
    const ids = new Set(results.tasks.filter((t) => !t.skipped).map((t) => t.id));
    return { ...prev, tasks: (prev.tasks || []).filter((t) => ids.has(t.id)) };
}

function gitCommit() {
    try { return execSync("git rev-parse --short HEAD", { cwd: ROOT, encoding: "utf-8" }).trim() + (execSync("git status --porcelain --untracked-files=no", { cwd: ROOT, encoding: "utf-8" }).trim() ? "+dirty" : ""); } catch { return null; }
}

// ---- main ------------------------------------------------------------------
async function main() {
    const args = parseArgs(process.argv.slice(2));
    const tasks = loadTasks(args);
    if (args.list) {
        for (const t of tasks) console.log(`${t.smoke ? "*" : " "} ${t.id.padEnd(24)} ${t.title}`);
        return;
    }
    if (!tasks.length) { console.error("No tasks selected."); process.exit(2); }

    // Budget guard.
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const ledger = readJson(LEDGER, { limitUsd: LEDGER_LIMIT_USD, totalUsd: 0, runs: [] });
    const remaining = LEDGER_LIMIT_USD - ledger.totalUsd;
    if (remaining <= 0 && !args.force) {
        console.error(`Refusing to run: benchmark spend so far is $${ledger.totalUsd.toFixed(4)} (limit $${LEDGER_LIMIT_USD}). Use --force to run anyway.`);
        process.exit(3);
    }
    const maxCost = args.force ? args.maxCost : Math.min(args.maxCost, remaining);
    console.log(`Benchmark: ${tasks.length} task(s); this run stops at $${maxCost.toFixed(2)}; spent so far $${ledger.totalUsd.toFixed(4)} of $${LEDGER_LIMIT_USD}.`);

    // Build.
    if (args.build) {
        console.log("Building...");
        const build = spawnSync(process.execPath, [path.join(ROOT, "scripts", "build.js")], { cwd: ROOT, encoding: "utf-8" });
        const out = `${build.stdout || ""}${build.stderr || ""}`;
        if (build.status !== 0 || /TypeScript errors/.test(out)) {
            console.error(out);
            if (!args.allowStaleBuild) {
                console.error("Build had TypeScript errors, so dist/ is the PREVIOUS build. Fix them or pass --allow-stale-build.");
                process.exit(4);
            }
        }
    }
    if (!fs.existsSync(path.join(ROOT, "dist", "evalMode.js"))) {
        console.error("dist/evalMode.js is missing: the build does not contain eval mode.");
        process.exit(4);
    }

    const started = [];
    let server;
    const cleanup = async () => {
        for (const child of started.reverse()) killTree(child);
        if (server) await server.close().catch(() => {});
    };
    process.on("SIGINT", async () => { console.log("\nInterrupted; cleaning up."); await cleanup(); process.exit(130); });

    try {
        server = await startServer(args.port);
        console.log(`Live view: ${server.siteA}/_live  (open it in any browser)`);
        console.log(`Test sites on ${server.siteA} and ${server.siteB}`);

        if (!(await isUp(RENDERER_URL))) {
            console.log("Starting the renderer dev server (Vite)...");
            const vite = spawn("npm", ["run", "dev"], { cwd: path.join(ROOT, "renderer"), shell: true, stdio: "ignore", windowsHide: true });
            started.push(vite);
            const by = Date.now() + 60_000;
            while (!(await isUp(RENDERER_URL))) {
                if (Date.now() > by) throw new Error("Vite dev server did not come up on :5173");
                await sleep(500);
            }
        } else {
            console.log("Renderer dev server already running on :5173 (left alone).");
        }

        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const safeLabel = (args.label || (args.smoke ? "smoke" : args.only ? "subset" : "full")).replace(/[^\w.-]+/g, "-").slice(0, 40);
        const outPath = path.join(RESULTS_DIR, `${stamp}_${safeLabel}.json`);
        const rawPath = path.join(LOGS_DIR, `${stamp}_${safeLabel}.raw.json`);
        const logPath = path.join(LOGS_DIR, `${stamp}_${safeLabel}.log`);
        const configPath = path.join(LOGS_DIR, `${stamp}_${safeLabel}.config.json`);
        const resolved = tasks.map((t) => resolveTask(t, server));
        fs.writeFileSync(configPath, JSON.stringify({
            tasks: resolved,
            siteUrl: server.siteB,
            outPath: rawPath,
            userDataDir: USER_DATA,
            maxCostUsd: maxCost,
            defaultTimeoutSec: args.timeout,
            label: args.label,
        }, null, 2));

        const electron = require("electron"); // path to the Electron binary
        const log = fs.createWriteStream(logPath);
        console.log(`Launching Electron (log: ${path.relative(ROOT, logPath)})...`);
        // Occlusion tracking would mark pages hidden on a locked screen (no paint, empty screenshots).
        // main.ts also sets this switch; passing it here keeps eval runs safe if that line moves.
        const child = spawn(electron, ["--disable-features=CalculateNativeWinOcclusion", path.join(ROOT, "dist", "main.js")], {
            cwd: ROOT,
            env: { ...process.env, INDUS_EVAL: configPath, INDUS_APPROVAL_MODE: "autonomous" },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: false,
        });
        started.push(child);
        const onData = (buf) => {
            log.write(buf);
            for (const line of buf.toString().split(/\r?\n/)) if (line.startsWith("[EVAL]")) console.log(line);
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", (buf) => log.write(buf));
        const overallMs = resolved.reduce((a, t) => a + (t.timeoutSec || args.timeout) * 1000 + 60_000, 120_000);
        const exitCode = await new Promise((resolve) => {
            const timer = setTimeout(() => { console.error("Electron exceeded the overall time limit; killing it."); killTree(child); }, overallMs);
            child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
        });
        log.end();

        const raw = readJson(rawPath, null);
        if (!raw) throw new Error(`Electron exited (code ${exitCode}) without writing results; see ${logPath}`);
        if (exitCode !== 0 || raw.partial) console.warn(`Warning: Electron exited with code ${exitCode}${raw.partial ? " before finishing all tasks (results are partial)" : ""}.`);

        const results = {
            ...raw,
            label: args.label,
            commit: gitCommit(),
            selection: args.only ? { only: args.only } : args.smoke ? "smoke" : "full",
            summary: summarize(raw),
        };
        fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
        fs.unlinkSync(rawPath);

        // Ledger.
        ledger.totalUsd = +(ledger.totalUsd + results.summary.costUsd).toFixed(6);
        ledger.limitUsd = LEDGER_LIMIT_USD;
        ledger.runs.push({ file: path.basename(outPath), label: args.label, date: new Date().toISOString(), tasks: results.summary.ran, costUsd: +results.summary.costUsd.toFixed(6), estimated: results.summary.costEstimated });
        fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2));

        // Report.
        const prevFile = previousResultsFile(outPath, results);
        const prev = prevFile ? readJson(prevFile, null) : null;
        console.log("");
        printTable(results, prev);
        console.log("");
        printSummary("this run", results.summary);
        if (prev) {
            const prevSame = sameTasks(prev, results);
            printSummary("previous", summarize(prevSame));
            console.log(`(previous = ${path.basename(prevFile)}${prev.label ? ` "${prev.label}"` : ""}, same tasks only; event loop is that run's whole-run figure)`);
        } else {
            console.log("(no previous results file to compare with)");
        }
        console.log(`\nResults: ${path.relative(ROOT, outPath)}`);
        console.log(`Spend: this run ${usd(results.summary.costUsd)}; all benchmark runs $${ledger.totalUsd.toFixed(4)} of $${LEDGER_LIMIT_USD}.`);
    } finally {
        await cleanup();
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
