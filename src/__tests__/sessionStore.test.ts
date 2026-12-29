import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { HistoryStore, SessionStore, isValidSessionId, type SessionStoreEvent } from "../sessionStore";
import { defaultFileWriter, writeFileAtomic, type FileWriter } from "../jsonFiles";
import { chatHistoryFor, chatTurnsSinceAgent, lastRoute, routeSwitchNotice, withoutRepeatedTask, withChatMarker, withViewMode, type DisplayMessage } from "../sessionMessages";

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "indus-sessions-"));
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The real writer, counting the files it writes. */
function countingWriter(): FileWriter & { writes: string[] } {
    const writes: string[] = [];
    return {
        writes,
        write: async (file, data) => { writes.push(path.basename(file)); await defaultFileWriter.write(file, data); },
        writeSync: (file, data) => { writes.push(path.basename(file)); defaultFileWriter.writeSync(file, data); },
        remove: defaultFileWriter.remove,
        removeSync: defaultFileWriter.removeSync,
    };
}

test("writeFileAtomic replaces the file and leaves no temp file; a failed write keeps the old content", async () => {
    const dir = tempDir();
    const file = path.join(dir, "a.json");
    await writeFileAtomic(file, "one");
    await writeFileAtomic(file, "two");
    assert.equal(fs.readFileSync(file, "utf-8"), "two");
    assert.deepEqual(fs.readdirSync(dir), ["a.json"]);

    // The temp file can't be written (a folder is in its way): the target is untouched.
    fs.mkdirSync(`${file}.${process.pid}.tmp`);
    await assert.rejects(writeFileAtomic(file, "three"));
    assert.equal(fs.readFileSync(file, "utf-8"), "two");
});

test("session writes are debounced: many changes, one write per file", async () => {
    const dir = tempDir();
    const writer = countingWriter();
    const store = new SessionStore({ dir, debounceMs: 30, writer });
    store.load();
    store.create("s1", { mode: "agent", incognito: false });
    for (let i = 0; i < 20; i++) store.appendMessages("s1", { role: "agent", text: `step ${i}` });
    store.update("s1", { status: "running" });
    assert.deepEqual(writer.writes, [], "nothing written before the debounce");
    await sleep(80);
    await store.flush();
    assert.deepEqual(writer.writes.sort(), ["index.json", "s1.json"]);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "s1.json"), "utf-8"));
    assert.equal(saved.messages.length, 20);
    assert.equal(saved.status, "running");
});

test("sessions load back after a restart; a run that was going becomes resumable; screenshots aren't written", async () => {
    const dir = tempDir();
    const first = new SessionStore({ dir, debounceMs: 10 });
    first.load();
    first.create("abc", { mode: "chat", incognito: false, title: "Find flights" });
    first.appendMessages("abc", { role: "user", text: "find flights" }, { role: "agent", text: "Opened a site" });
    const t = first.transcript("abc")!;
    t.notes = "price: 120";
    t.checklist = [{ text: "search", done: true }];
    t.messages.push({ role: "user", kind: "task", content: "find flights" });
    t.messages.push({ role: "user", kind: "observation", content: "page", placeholder: "old page", image: "data:image/png;base64,AAAA" });
    first.transcriptChanged("abc", t);
    first.update("abc", { status: "running", handedOff: true, titled: true });
    await first.flush();

    const second = new SessionStore({ dir });
    second.load();
    const [summary] = second.list(false);
    assert.equal(summary.id, "abc");
    assert.equal(summary.title, "Find flights");
    assert.equal(summary.status, "interrupted");
    assert.equal(summary.resumable, true);
    assert.equal(second.info("abc")?.handedOff, true);
    const view = second.view("abc")!;
    assert.deepEqual(view.messages.map(m => m.text), ["find flights", "Opened a site"]);
    assert.equal(view.notes, "price: 120");
    assert.deepEqual(view.checklist, [{ text: "search", done: true }]);
    const restored = second.transcript("abc")!;
    assert.equal(restored.messages.length, 2);
    assert.equal((restored.messages[1] as { image?: string }).image, undefined);
    assert.equal(second.hasTranscript("abc"), true);
});

test("incognito sessions are never written", async () => {
    const dir = tempDir();
    const writer = countingWriter();
    const store = new SessionStore({ dir, debounceMs: 5, writer });
    store.load();
    store.create("private1", { mode: "chat", incognito: true });
    store.appendMessages("private1", { role: "user", text: "secret" });
    store.transcriptChanged("private1", store.transcript("private1")!);
    await sleep(30);
    await store.flush();
    assert.deepEqual(writer.writes, []);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(store.list(true).length, 1);
    assert.equal(store.list(false).length, 0);

    // With a regular session around, the index still leaves the private one out.
    store.create("public1", { mode: "agent", incognito: false });
    await store.flush();
    assert.ok(!fs.readdirSync(dir).some(n => n.startsWith("private1")));
    assert.ok(!fs.readFileSync(path.join(dir, "index.json"), "utf-8").includes("private1"));
    store.dropIncognito();
    assert.equal(store.list(true).length, 0);
});

test("a broken session file is set aside and the others still load; a broken index is rebuilt", async () => {
    const dir = tempDir();
    const store = new SessionStore({ dir });
    store.load();
    store.create("good", { mode: "agent", incognito: false });
    store.appendMessages("good", { role: "user", text: "hello" });
    store.create("bad", { mode: "agent", incognito: false });
    await store.flush();
    fs.writeFileSync(path.join(dir, "bad.json"), "{ not json");

    const events: SessionStoreEvent[] = [];
    const reopened = new SessionStore({ dir, onEvent: e => events.push(e), log: () => {} });
    reopened.load();
    assert.equal(reopened.list(false).length, 2);
    assert.equal(reopened.view("bad"), null);
    assert.ok(events.some(e => e.type === "removed" && e.id === "bad"));
    assert.equal(reopened.view("good")?.messages[0].text, "hello");
    assert.ok(fs.existsSync(path.join(dir, "bad.json.corrupt")));

    fs.writeFileSync(path.join(dir, "index.json"), "garbage");
    const rebuilt = new SessionStore({ dir, log: () => {} });
    rebuilt.load();
    assert.deepEqual(rebuilt.list(false).map(s => s.id), ["good"]);
    assert.equal(rebuilt.view("good")?.messages.length, 1);
});

test("message updates send only what changed; removal deletes the file", async () => {
    const dir = tempDir();
    const events: SessionStoreEvent[] = [];
    const store = new SessionStore({ dir, onEvent: e => events.push(e) });
    store.load();
    store.create("s", { mode: "auto", incognito: false });
    store.appendMessages("s", { role: "user", text: "a" }, { role: "reply", text: "b" });
    store.appendMessages("s", { role: "agent", text: "c" });
    const messageEvents = events.filter(e => e.type === "messages");
    assert.deepEqual(messageEvents.map(e => e.type === "messages" && [e.from, e.messages.length]), [[0, 2], [2, 1]]);
    store.updateMessages("s", prev => prev.slice(0, 1));
    const last = events.filter(e => e.type === "messages").pop()!;
    assert.ok(last.type === "messages" && last.from === 1 && last.messages.length === 0);

    await store.flush();
    assert.ok(fs.existsSync(path.join(dir, "s.json")));
    store.remove("s");
    await store.flush();
    assert.ok(!fs.existsSync(path.join(dir, "s.json")));
    assert.ok(events.some(e => e.type === "removed" && e.id === "s"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf-8")).sessions.length, 0);
});

test("only the most recent sessions are kept; ids must be plain", () => {
    let clock = 0;
    const store = new SessionStore({ dir: null, maxSessions: 2, now: () => ++clock });
    store.create("one", { mode: "agent", incognito: false });
    store.create("two", { mode: "agent", incognito: false });
    store.create("three", { mode: "agent", incognito: false });
    assert.deepEqual(store.list(false).map(s => s.id), ["three", "two"]);
    assert.equal(isValidSessionId("../evil"), false);
    assert.equal(isValidSessionId("index"), false);
    assert.equal(isValidSessionId(crypto.randomUUID()), true);
    assert.throws(() => store.create("a/b", { mode: "agent", incognito: false }));
});

test("history is capped, skips repeats, takes titles, persists and survives a broken file", async () => {
    const dir = tempDir();
    const file = path.join(dir, "history.json");
    let clock = 0;
    const history = new HistoryStore({ file, cap: 3, debounceMs: 5, now: () => ++clock });
    history.load();
    for (const url of ["https://a", "https://b", "https://b", "https://c", "https://d"]) history.add(url);
    assert.deepEqual(history.list().map(e => e.url), ["https://d", "https://c", "https://b"]);
    assert.equal(history.setTitle("https://d", "D page"), true);
    assert.equal(history.setTitle("https://c", "not newest"), false);
    await history.flush();

    const reloaded = new HistoryStore({ file, cap: 3 });
    reloaded.load();
    assert.deepEqual(reloaded.list().map(e => e.title), ["D page", "https://c", "https://b"]);
    reloaded.clear();
    await reloaded.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")).entries, []);

    fs.writeFileSync(file, "{{{");
    const broken = new HistoryStore({ file, log: () => {} });
    broken.load();
    assert.deepEqual(broken.list(), []);
});

test("conversation helpers: route, chat turns since the agent, chat history", () => {
    const msgs: DisplayMessage[] = [
        { role: "user", text: "hi" },
        { role: "reply", text: "hello" },
        { role: "user", text: "book a table" },
    ];
    assert.equal(lastRoute(msgs), "chat");
    assert.deepEqual(chatTurnsSinceAgent(msgs).map(t => t.content), ["hi", "hello", "book a table"]);
    assert.deepEqual(withoutRepeatedTask(chatTurnsSinceAgent(msgs), " book a table ").length, 2);
    assert.deepEqual(routeSwitchNotice("agent", msgs, "auto"), [{ role: "mode", text: "agent" }]);
    assert.deepEqual(routeSwitchNotice("chat", [], "auto"), []);
    assert.deepEqual(routeSwitchNotice("chat", [], "agent"), [{ role: "mode", text: "chat" }]);

    const afterAgent: DisplayMessage[] = [...msgs, { role: "mode", text: "agent" }, { role: "agent", text: "Opened site" }, { role: "reply", text: "Booked" }];
    assert.equal(lastRoute(afterAgent), "agent");
    assert.deepEqual(chatTurnsSinceAgent(afterAgent), []);
    const history = chatHistoryFor([...withChatMarker(afterAgent), { role: "user", text: "thanks" }]);
    assert.deepEqual(history.map(t => t.role), ["user", "assistant", "user", "assistant", "user"]);
    assert.match(history[3].content, /\[Browser agent actions taken \(steps\): Opened site\]\n\[Browser agent finished and answered\]: Booked/);
    assert.equal(withViewMode([{ role: "view", text: "dom" }], "dom").length, 1);
    assert.equal(withViewMode([{ role: "view", text: "dom" }], "visual").length, 2);
});

test("narration messages count as agent activity and reach the chat model's history", () => {
    const msgs: DisplayMessage[] = [
        { role: "user", text: "find a kettle" },
        { role: "narration", text: "Starting with a search." },
        { role: "agent", text: 'Click "Search" → page changed' },
    ];
    assert.equal(lastRoute(msgs), "agent");
    assert.deepEqual(chatTurnsSinceAgent([...msgs, { role: "reply", text: "Done" }]), []);
    const history = chatHistoryFor([...msgs, { role: "reply", text: "Done" }]);
    assert.match(history[1].content, /Starting with a search\. → Click "Search" → page changed/);
});
