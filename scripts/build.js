// Builds the main process. A TypeScript error does not fail the build: tsc runs with
// noEmitOnError, so dist/ keeps the previous successful build, and a clear warning is printed
// so `npm start` still launches (the previous version) without hiding the errors.
const { spawnSync } = require("child_process");
const { cpSync, existsSync } = require("fs");
const { join } = require("path");

const root = join(__dirname, "..");
const tsc = require.resolve("typescript/bin/tsc");
const result = spawnSync(process.execPath, [tsc, "-p", root], { stdio: "inherit" });

if (result.status !== 0) {
    const hasPrevious = existsSync(join(root, "dist", "main.js"));
    const line = "=".repeat(72);
    console.warn(`\n\x1b[33m${line}\n WARNING: TypeScript errors (see above). Nothing new was emitted.\n ${hasPrevious ? "Running the PREVIOUS successful build from dist/." : "There is no previous build in dist/, so the app cannot start."}\n${line}\x1b[0m\n`);
}

cpSync(join(root, "src", "agent", "prompts"), join(root, "dist", "agent", "prompts"), { recursive: true });
