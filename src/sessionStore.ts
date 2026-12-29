// Main-owned sidebar conversations and browsing history (PLAN.md 3.5). Pure Node, no Electron:
// main.ts wires it to IPC and to the agents. The renderer only displays what it is sent here
// and sends intents back.
//
// Persistence: JSON files in a folder under userData, one per session plus a small index of
// summaries (so startup reads only the index; a session's file is read when it is first
// opened or resumed). Writes are debounced and atomic (jsonFiles.ts). Incognito sessions live
// in memory only and are never written. A store made without a folder writes nothing at all
// (the benchmark's runs, tests).
import fs from "fs";
import path from "path";
import { createTranscript, isTranscript, type AgentTranscript, type ChecklistItem } from "./agent/transcript";
import { defaultFileWriter, readJsonFile, type FileWriter } from "./jsonFiles";
import { isDisplayMessage, isSessionMode, type DisplayMessage, type SessionMode } from "./sessionMessages";

/**
 * Where a conversation's agent stands. idle: no agent run yet; running / paused: a run is in
 * progress; the rest are how the last run ended (agent.ts AgentRunStatus), plus interrupted:
 * the app was closed while it ran.
 */
export type SessionStatus = "idle" | "running" | "paused" | "done" | "warned" | "stopped" | "budget" | "stuck" | "failed" | "interrupted";

const STATUSES = new Set<SessionStatus>(["idle", "running", "paused", "done", "warned", "stopped", "budget", "stuck", "failed", "interrupted"]);

/** What the session list shows. Small: sent to the UI whenever one of these fields changes. */
export type SessionSummary = {
    id: string;
    title: string;
    mode: SessionMode;
    status: SessionStatus;
    /** The last run's transcript is kept and Resume continues it. */
    resumable: boolean;
    /** A chat reply is being written. */
    chatBusy: boolean;
    createdAt: number;
    updatedAt: number;
};

/** A conversation as the UI shows it. The model transcript itself never leaves main. */
export type SessionView = SessionSummary & {
    messages: DisplayMessage[];
    notes: string;
    checklist: ChecklistItem[];
};

/** Fields main may change on a session. */
export type SessionPatch = Partial<Pick<SessionRecord, "title" | "titled" | "mode" | "status" | "resumable" | "handedOff" | "chatBusy">>;

/** Sent to the UI windows by main.ts; `incognito` says which windows the session belongs to. */
export type SessionStoreEvent =
    | { type: "summary"; incognito: boolean; summary: SessionSummary }
    | { type: "removed"; incognito: boolean; id: string }
    /** The session's messages from index `from` on are now `messages` (usually an append). */
    | { type: "messages"; incognito: boolean; id: string; from: number; messages: DisplayMessage[] }
    | { type: "detail"; incognito: boolean; id: string; notes: string; checklist: ChecklistItem[] };

type SessionRecord = {
    id: string;
    title: string;
    /** A generated title was asked for, so it isn't again. */
    titled: boolean;
    mode: SessionMode;
    status: SessionStatus;
    resumable: boolean;
    /** A chat conversation handed a task to the agent; it goes back to chat when the run ends. */
    handedOff: boolean;
    createdAt: number;
    updatedAt: number;
    /** Memory only, never written. */
    incognito: boolean;
    /** Not persisted. */
    chatBusy: boolean;
    /** messages and transcript have been read from the session's file. */
    loaded: boolean;
    messages: DisplayMessage[];
    transcript: AgentTranscript | null;
};

/** The index file's entry for a session (and the head of its own file). */
type StoredSummary = Pick<SessionRecord, "id" | "title" | "titled" | "mode" | "status" | "resumable" | "handedOff" | "createdAt" | "updatedAt">;

export type SessionStoreOptions = {
    /** Folder for the JSON files; null = keep everything in memory. */
    dir: string | null;
    debounceMs?: number;
    /** Persisted sessions kept; the least recently updated idle ones beyond this are deleted. */
    maxSessions?: number;
    /** Displayed messages kept per session (the oldest are dropped). */
    maxMessages?: number;
    writer?: FileWriter;
    now?: () => number;
    onEvent?: (event: SessionStoreEvent) => void;
    log?: (message: string, error?: unknown) => void;
};

const INDEX_FILE = "index.json";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_TITLE = 200;
const MAX_MESSAGE_CHARS = 50_000;

/** Session ids become file names, so only plain ones are accepted. */
export function isValidSessionId(id: unknown): id is string {
    return typeof id === "string" && ID_PATTERN.test(id) && id !== "index";
}

/** JSON replacer for transcripts: the newest observation's screenshot isn't worth a file write (a resumed run takes a new one). */
function dropImages(this: unknown, key: string, value: unknown): unknown {
    if (key === "image" && (this as { kind?: unknown } | null)?.kind === "observation") return undefined;
    return value;
}

function storedSummary(r: SessionRecord): StoredSummary {
    return { id: r.id, title: r.title, titled: r.titled, mode: r.mode, status: r.status, resumable: r.resumable, handedOff: r.handedOff, createdAt: r.createdAt, updatedAt: r.updatedAt };
}

function parseStoredSummary(value: unknown): StoredSummary | null {
    const v = value as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || !isValidSessionId(v.id)) return null;
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
    return {
        id: v.id,
        title: typeof v.title === "string" ? v.title.slice(0, MAX_TITLE) : "Untitled",
        titled: v.titled === true,
        mode: isSessionMode(v.mode) ? v.mode : "agent",
        status: STATUSES.has(v.status as SessionStatus) ? (v.status as SessionStatus) : "idle",
        resumable: v.resumable === true,
        handedOff: v.handedOff === true,
        createdAt: num(v.createdAt),
        updatedAt: num(v.updatedAt),
    };
}

export class SessionStore {
    private readonly sessions = new Map<string, SessionRecord>();
    private readonly dir: string | null;
    private readonly debounceMs: number;
    private readonly maxSessions: number;
    private readonly maxMessages: number;
    private readonly writer: FileWriter;
    private readonly now: () => number;
    private readonly onEvent: (event: SessionStoreEvent) => void;
    private readonly log: (message: string, error?: unknown) => void;

    private readonly dirty = new Set<string>();
    private indexDirty = false;
    private timer: ReturnType<typeof setTimeout> | null = null;
    /** File operations run one after another, in order. */
    private queue: Promise<void> = Promise.resolve();

    constructor(options: SessionStoreOptions) {
        this.dir = options.dir;
        this.debounceMs = options.debounceMs ?? 500;
        this.maxSessions = options.maxSessions ?? 200;
        this.maxMessages = options.maxMessages ?? 1000;
        this.writer = options.writer ?? defaultFileWriter;
        this.now = options.now ?? Date.now;
        this.onEvent = options.onEvent ?? (() => {});
        this.log = options.log ?? ((message, error) => console.warn(`[Sessions] ${message}`, error ?? ""));
    }

    // ---- Loading ---------------------------------------------------------------

    /** Reads the index (or, if it's missing or broken, rebuilds it from the session files). */
    load(): void {
        if (!this.dir) return;
        fs.mkdirSync(this.dir, { recursive: true });
        let entries: StoredSummary[] | null = null;
        let broken = false;
        try {
            const index = readJsonFile(this.file(INDEX_FILE)) as { sessions?: unknown } | undefined;
            if (index && Array.isArray(index.sessions)) {
                entries = index.sessions.map(parseStoredSummary).filter((s): s is StoredSummary => !!s);
            }
        } catch (error) {
            broken = true;
            this.log("The session index could not be read; rebuilding it from the session files.", error);
        }
        if (entries) {
            for (const entry of entries) this.sessions.set(entry.id, this.recordFrom(entry, false));
        } else {
            this.rebuildFromFiles();
            this.indexDirty = broken || this.sessions.size > 0;
        }
        // A run that was going when the app closed can be resumed.
        for (const r of this.sessions.values()) {
            if (r.status === "running" || r.status === "paused") {
                r.status = "interrupted";
                r.resumable = true;
                this.indexDirty = true;
            }
        }
        this.removeStrayTempFiles();
        if (this.indexDirty) this.schedule();
    }

    private recordFrom(entry: StoredSummary, loaded: boolean): SessionRecord {
        return { ...entry, incognito: false, chatBusy: false, loaded, messages: [], transcript: null };
    }

    private rebuildFromFiles(): void {
        let names: string[] = [];
        try {
            names = fs.readdirSync(this.dir!).filter(n => n.endsWith(".json") && n !== INDEX_FILE);
        } catch {
            return;
        }
        for (const name of names) {
            const id = name.slice(0, -".json".length);
            if (!isValidSessionId(id)) continue;
            const record = this.readSessionFile(id);
            if (record) this.sessions.set(id, record);
        }
    }

    private removeStrayTempFiles(): void {
        try {
            for (const name of fs.readdirSync(this.dir!)) {
                if (name.endsWith(".tmp")) fs.rmSync(this.file(name), { force: true });
            }
        } catch {
            // Not important.
        }
    }

    /** Reads a session's own file; null (and the file set aside) if it is missing or broken. */
    private readSessionFile(id: string): SessionRecord | null {
        const file = this.file(`${id}.json`);
        let data: Record<string, unknown> | undefined;
        try {
            data = readJsonFile(file) as Record<string, unknown> | undefined;
        } catch (error) {
            this.log(`Session file ${id}.json is broken; it was set aside.`, error);
            try { fs.renameSync(file, `${file}.corrupt`); } catch { /* ignore */ }
            return null;
        }
        const summary = data ? parseStoredSummary(data) : null;
        if (!data || !summary || summary.id !== id) return null;
        const record = this.recordFrom(summary, true);
        record.messages = Array.isArray(data.messages) ? data.messages.filter(isDisplayMessage).slice(-this.maxMessages) : [];
        record.transcript = isTranscript(data.transcript) ? data.transcript : null;
        if (!record.transcript) record.resumable = false;
        return record;
    }

    /** Makes sure a persisted session's messages and transcript are in memory. False if its file is gone or broken (it is then dropped). */
    private ensureLoaded(r: SessionRecord): boolean {
        if (r.loaded || r.incognito || !this.dir) {
            r.loaded = true;
            return true;
        }
        const fromFile = this.readSessionFile(r.id);
        if (!fromFile) {
            this.sessions.delete(r.id);
            this.dirty.delete(r.id);
            this.indexDirty = true;
            this.schedule();
            this.onEvent({ type: "removed", incognito: false, id: r.id });
            return false;
        }
        r.messages = fromFile.messages;
        r.transcript = fromFile.transcript;
        if (!r.transcript) r.resumable = false;
        r.loaded = true;
        return true;
    }

    // ---- Reading ---------------------------------------------------------------

    has(id: string): boolean {
        return this.sessions.has(id);
    }

    /** Summaries of the regular (or the incognito) sessions, most recently updated first. */
    list(incognito: boolean): SessionSummary[] {
        return [...this.sessions.values()]
            .filter(r => r.incognito === incognito)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(r => this.summary(r));
    }

    /** The session as the UI shows it; null if there is no such session (or its file is broken). */
    view(id: string): SessionView | null {
        const r = this.sessions.get(id);
        if (!r || !this.ensureLoaded(r)) return null;
        return { ...this.summary(r), messages: [...r.messages], notes: r.transcript?.notes ?? "", checklist: [...(r.transcript?.checklist ?? [])] };
    }

    /** Fields main's logic needs (mode, hand-off, title state...); null if there is no such session. */
    info(id: string): (SessionSummary & { titled: boolean; handedOff: boolean; incognito: boolean }) | null {
        const r = this.sessions.get(id);
        return r ? { ...this.summary(r), titled: r.titled, handedOff: r.handedOff, incognito: r.incognito } : null;
    }

    messages(id: string): readonly DisplayMessage[] {
        const r = this.sessions.get(id);
        return r && this.ensureLoaded(r) ? r.messages : [];
    }

    private summary(r: SessionRecord): SessionSummary {
        return { id: r.id, title: r.title, mode: r.mode, status: r.status, resumable: r.resumable, chatBusy: r.chatBusy, createdAt: r.createdAt, updatedAt: r.updatedAt };
    }

    // ---- Changing --------------------------------------------------------------

    /** Creates a session (an id the UI picked for its new conversation). */
    create(id: string, options: { mode: SessionMode; incognito: boolean; title?: string }): SessionSummary {
        if (!isValidSessionId(id)) throw new Error("Invalid session id.");
        if (this.sessions.has(id)) throw new Error("Session already exists.");
        const now = this.now();
        const r: SessionRecord = {
            id,
            title: (options.title ?? "New conversation").slice(0, MAX_TITLE),
            titled: false,
            mode: options.mode,
            status: "idle",
            resumable: false,
            handedOff: false,
            createdAt: now,
            updatedAt: now,
            incognito: options.incognito,
            chatBusy: false,
            loaded: true,
            messages: [],
            transcript: null,
        };
        this.sessions.set(id, r);
        this.markDirty(r, true);
        this.emitSummary(r);
        this.enforceCap();
        return this.summary(r);
    }

    update(id: string, patch: SessionPatch): void {
        const r = this.sessions.get(id);
        if (!r) return;
        let changed = false;
        let persist = false;
        for (const key of Object.keys(patch) as (keyof SessionPatch)[]) {
            let value = patch[key];
            if (value === undefined || r[key] === value) continue;
            if (key === "title") value = String(value).slice(0, MAX_TITLE);
            (r as Record<string, unknown>)[key] = value;
            changed = true;
            if (key !== "chatBusy") persist = true;
        }
        if (!changed) return;
        if (persist) this.markDirty(r, true);
        this.emitSummary(r);
    }

    /** Replaces the session's messages with `fn(current)`; the UI is sent only what changed. */
    updateMessages(id: string, fn: (messages: readonly DisplayMessage[]) => DisplayMessage[]): void {
        const r = this.sessions.get(id);
        if (!r || !this.ensureLoaded(r)) return;
        const before = r.messages;
        let next = fn(before).map(m => (m.text.length > MAX_MESSAGE_CHARS ? { role: m.role, text: m.text.slice(0, MAX_MESSAGE_CHARS) } : m));
        if (next.length > this.maxMessages) next = next.slice(next.length - this.maxMessages);
        let from = 0;
        const shared = Math.min(before.length, next.length);
        while (from < shared && before[from].role === next[from].role && before[from].text === next[from].text) from++;
        if (from === before.length && from === next.length) return;
        r.messages = next;
        r.updatedAt = this.now();
        this.markDirty(r, true);
        this.onEvent({ type: "messages", incognito: r.incognito, id, from, messages: next.slice(from) });
        this.emitSummary(r);
    }

    appendMessages(id: string, ...messages: DisplayMessage[]): void {
        if (messages.length) this.updateMessages(id, prev => [...prev, ...messages]);
    }

    /** The session's agent transcript (the live object the agent runtime works on); made if it has none. */
    transcript(id: string): AgentTranscript | null {
        const r = this.sessions.get(id);
        if (!r || !this.ensureLoaded(r)) return null;
        if (!r.transcript) {
            r.transcript = createTranscript();
            this.markDirty(r, true);
        }
        return r.transcript;
    }

    /** True if the session's transcript holds anything to resume. */
    hasTranscript(id: string): boolean {
        const r = this.sessions.get(id);
        return !!r && this.ensureLoaded(r) && !!r.transcript && r.transcript.messages.length > 0;
    }

    /** The agent changed the transcript (agent.ts onTranscriptChange): write it soon. */
    transcriptChanged(id: string, transcript: AgentTranscript): void {
        const r = this.sessions.get(id);
        if (!r) return;
        r.transcript = transcript;
        this.markDirty(r, true);
    }

    /** The notepad or checklist (both in the transcript) changed: tell the UI. */
    detailChanged(id: string): void {
        const r = this.sessions.get(id);
        if (!r) return;
        this.onEvent({ type: "detail", incognito: r.incognito, id, notes: r.transcript?.notes ?? "", checklist: [...(r.transcript?.checklist ?? [])] });
    }

    remove(id: string): void {
        const r = this.sessions.get(id);
        if (!r) return;
        this.sessions.delete(id);
        this.dirty.delete(id);
        if (!r.incognito && this.dir) {
            const file = this.file(`${id}.json`);
            this.enqueue(() => this.writer.remove(file));
            this.indexDirty = true;
            this.schedule();
        }
        this.onEvent({ type: "removed", incognito: r.incognito, id });
    }

    /** Forgets every incognito session (the last incognito window closed). */
    dropIncognito(): void {
        for (const r of [...this.sessions.values()]) if (r.incognito) this.remove(r.id);
    }

    private enforceCap(): void {
        const persisted = [...this.sessions.values()].filter(r => !r.incognito);
        if (persisted.length <= this.maxSessions) return;
        const removable = persisted
            .filter(r => r.status !== "running" && r.status !== "paused" && !r.chatBusy)
            .sort((a, b) => a.updatedAt - b.updatedAt);
        for (const r of removable.slice(0, persisted.length - this.maxSessions)) this.remove(r.id);
    }

    private emitSummary(r: SessionRecord): void {
        this.onEvent({ type: "summary", incognito: r.incognito, summary: this.summary(r) });
    }

    // ---- Writing ---------------------------------------------------------------

    private file(name: string): string {
        return path.join(this.dir!, name);
    }

    private markDirty(r: SessionRecord, sessionFile: boolean): void {
        if (r.incognito || !this.dir) return;
        if (sessionFile) this.dirty.add(r.id);
        this.indexDirty = true;
        this.schedule();
    }

    private schedule(): void {
        if (!this.dir || this.timer) return;
        this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.debounceMs);
    }

    private enqueue(op: () => Promise<void>): Promise<void> {
        this.queue = this.queue.then(op).catch(error => this.log("A session file could not be written.", error));
        return this.queue;
    }

    /** Writes everything changed so far now (state as of this call). Resolves when it is on disk. */
    flush(): Promise<void> {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (!this.dir) return this.queue;
        for (const id of [...this.dirty]) {
            const r = this.sessions.get(id);
            this.dirty.delete(id);
            if (!r || r.incognito || !r.loaded) continue;
            const data = JSON.stringify({ version: 1, ...storedSummary(r), messages: r.messages, transcript: r.transcript }, dropImages);
            const file = this.file(`${id}.json`);
            this.enqueue(() => this.writer.write(file, data));
        }
        if (this.indexDirty) {
            this.indexDirty = false;
            const sessions = [...this.sessions.values()].filter(r => !r.incognito).map(storedSummary);
            const data = JSON.stringify({ version: 1, sessions });
            const file = this.file(INDEX_FILE);
            this.enqueue(() => this.writer.write(file, data));
        }
        return this.queue;
    }
}

// ---- Browsing history ----------------------------------------------------------

export type HistoryEntry = { url: string; title: string; visitedAt: number };

/** What changed in the history, for the UI's copy of it. */
export type HistoryEvent =
    | { type: "add"; entry: HistoryEntry }
    | { type: "title"; url: string; title: string }
    | { type: "clear" };

export type HistoryStoreOptions = {
    /** JSON file; null = memory only. */
    file: string | null;
    /** Entries kept (newest first). */
    cap?: number;
    debounceMs?: number;
    writer?: FileWriter;
    now?: () => number;
    log?: (message: string, error?: unknown) => void;
};

const MAX_URL = 4096;
const MAX_HISTORY_TITLE = 500;

function parseHistoryEntry(value: unknown): HistoryEntry | null {
    const v = value as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || typeof v.url !== "string" || !v.url) return null;
    return {
        url: v.url.slice(0, MAX_URL),
        title: typeof v.title === "string" ? v.title.slice(0, MAX_HISTORY_TITLE) : v.url.slice(0, MAX_HISTORY_TITLE),
        visitedAt: typeof v.visitedAt === "number" && Number.isFinite(v.visitedAt) ? v.visitedAt : 0,
    };
}

/** The pages visited in regular windows, newest first, capped; one JSON file. */
export class HistoryStore {
    readonly cap: number;
    private entries: HistoryEntry[] = [];
    private readonly file: string | null;
    private readonly debounceMs: number;
    private readonly writer: FileWriter;
    private readonly now: () => number;
    private readonly log: (message: string, error?: unknown) => void;
    private dirty = false;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private queue: Promise<void> = Promise.resolve();

    constructor(options: HistoryStoreOptions) {
        this.file = options.file;
        this.cap = options.cap ?? 3000;
        this.debounceMs = options.debounceMs ?? 1000;
        this.writer = options.writer ?? defaultFileWriter;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? ((message, error) => console.warn(`[History] ${message}`, error ?? ""));
    }

    load(): void {
        if (!this.file) return;
        try {
            const data = readJsonFile(this.file) as { entries?: unknown } | undefined;
            const list = Array.isArray(data?.entries) ? data!.entries as unknown[] : [];
            this.entries = list.map(parseHistoryEntry).filter((e): e is HistoryEntry => !!e).slice(0, this.cap);
        } catch (error) {
            this.log("The history file could not be read; starting with an empty history.", error);
            try { fs.renameSync(this.file, `${this.file}.corrupt`); } catch { /* ignore */ }
            this.entries = [];
        }
    }

    list(): readonly HistoryEntry[] {
        return this.entries;
    }

    /** Records a visit; null if it was the same page as the newest entry (nothing changed). */
    add(url: string): HistoryEntry | null {
        if (typeof url !== "string" || !url) return null;
        url = url.slice(0, MAX_URL);
        if (this.entries[0]?.url === url) return null;
        const entry: HistoryEntry = { url, title: url.slice(0, MAX_HISTORY_TITLE), visitedAt: this.now() };
        this.entries.unshift(entry);
        if (this.entries.length > this.cap) this.entries.length = this.cap;
        this.markDirty();
        return entry;
    }

    /** Names the newest entry, if it is `url` (a page's title arrives after its visit). */
    setTitle(url: string, title: string): boolean {
        const first = this.entries[0];
        if (!first || first.url !== url || typeof title !== "string" || !title) return false;
        title = title.slice(0, MAX_HISTORY_TITLE);
        if (first.title === title) return false;
        this.entries[0] = { ...first, title };
        this.markDirty();
        return true;
    }

    clear(): void {
        if (this.entries.length === 0) return;
        this.entries = [];
        this.markDirty();
    }

    /** Forgets the visits at or after `since` (ms); returns how many went. */
    removeSince(since: number): number {
        const before = this.entries.length;
        this.entries = this.entries.filter((e) => e.visitedAt < since);
        const removed = before - this.entries.length;
        if (removed) this.markDirty();
        return removed;
    }

    private markDirty(): void {
        if (!this.file) return;
        this.dirty = true;
        if (!this.timer) this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.debounceMs);
    }

    flush(): Promise<void> {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.file && this.dirty) {
            this.dirty = false;
            const data = JSON.stringify({ version: 1, entries: this.entries });
            const file = this.file;
            this.queue = this.queue.then(() => this.writer.write(file, data)).catch(error => this.log("The history file could not be written.", error));
        }
        return this.queue;
    }
}
