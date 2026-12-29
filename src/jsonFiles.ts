// Small JSON-file helpers for the main-owned stores (sessionStore.ts). Pure Node, no Electron.
// Every write is atomic: the data goes to a temp file next to the target, which is then
// renamed over it, so a crash mid-write leaves the old file intact rather than half a file.
import fs from "fs";

/** How files are written. Swappable so tests can count or fail writes. */
export type FileWriter = {
    write(file: string, data: string): Promise<void>;
    writeSync(file: string, data: string): void;
    remove(file: string): Promise<void>;
    removeSync(file: string): void;
};

const RENAME_TRIES = 4;

function tempPath(file: string): string {
    return `${file}.${process.pid}.tmp`;
}

function isTransient(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException)?.code;
    // Windows: a virus scanner or the indexer may hold the target open for a moment.
    return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/** Writes `data` to `file` atomically (temp file + rename). Retries a rename blocked for a moment. */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
    const tmp = tempPath(file);
    await fs.promises.writeFile(tmp, data, "utf-8");
    for (let attempt = 1; ; attempt++) {
        try {
            await fs.promises.rename(tmp, file);
            return;
        } catch (error) {
            if (attempt >= RENAME_TRIES || !isTransient(error)) {
                await fs.promises.rm(tmp, { force: true }).catch(() => {});
                throw error;
            }
            await new Promise(resolve => setTimeout(resolve, 25 * attempt));
        }
    }
}

/** Synchronous writeFileAtomic, for the final flush when the app quits. */
export function writeFileAtomicSync(file: string, data: string): void {
    const tmp = tempPath(file);
    fs.writeFileSync(tmp, data, "utf-8");
    for (let attempt = 1; ; attempt++) {
        try {
            fs.renameSync(tmp, file);
            return;
        } catch (error) {
            if (attempt >= RENAME_TRIES || !isTransient(error)) {
                try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
                throw error;
            }
            const until = Date.now() + 25 * attempt;
            while (Date.now() < until) { /* brief wait; only at quit */ }
        }
    }
}

export const defaultFileWriter: FileWriter = {
    write: writeFileAtomic,
    writeSync: writeFileAtomicSync,
    remove: (file) => fs.promises.rm(file, { force: true }),
    removeSync: (file) => fs.rmSync(file, { force: true }),
};

/** Reads and parses a JSON file. `undefined` if it doesn't exist; throws if it can't be parsed. */
export function readJsonFile(file: string): unknown {
    let text: string;
    try {
        text = fs.readFileSync(file, "utf-8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
    }
    return JSON.parse(text);
}
