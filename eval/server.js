// Local, deterministic test sites for the benchmark (eval/sites/), plus a tiny state API the
// pages report to, so tasks can be checked in code ("did the form submission arrive?").
//
// Two hostnames point at the same server so tasks can span "two sites":
//   site A = http://localhost:PORT   site B = http://127.0.0.1:PORT
// It listens on 127.0.0.1 and ::1 only (never on the network).
//
// API (JSON):
//   POST /api/record/<collection>   body = any JSON object -> stored; returns { ok, id, ref }
//   GET  /api/state                  -> { <collection>: [records...] }
//   POST /api/reset                  -> clears everything (the runner calls it before each task)
//   GET  /api/orders?page=N          -> same-URL pagination data (sites/sameurl)
//   GET  /api/slow?ms=N              -> waits N ms, then { ok: true } (spinner pages)
//
// Live view: GET /_live (page), /_live/stream (SSE), POST /_live/event (from eval mode).
//
// Standalone: `node eval/server.js [port]` to click through the sites by hand.

const http = require("http");
const fs = require("fs");
const path = require("path");

const SITES = path.join(__dirname, "sites");
const DEFAULT_PORT = 4791;

const TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

// Reference prefixes for records whose id the agent must read back (e.g. a booking number).
const REF_PREFIX = { bookings: "BK", orders: "ORD", tickets: "TCK", pricematch: "PM", inquiries: "INQ" };

let state = {};
let counter = 0;

// Live view of a running benchmark (eval/live.html at /_live): eval mode posts events here and
// the page receives them over Server-Sent Events. Kept apart from `state`: /api/reset never clears it.
const LIVE_PAGE = path.join(__dirname, "live.html");
const liveEvents = [];
const liveClients = new Set();
function pushLive(event) {
    if (event.type === "run") liveEvents.length = 0; // a new run starts a fresh view
    liveEvents.push(event);
    if (liveEvents.length > 5000) liveEvents.splice(0, liveEvents.length - 5000);
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of liveClients) res.write(line);
}

function reset() {
    state = {};
    counter = 0;
}

/** Deterministic order list for the same-URL pagination page: 6 pages of 8 orders. */
const CUSTOMERS = ["Ines Duarte", "Marek Novak", "Aiko Tanaka", "Samuel Osei", "Lena Fischer", "Ravi Menon", "Chloe Martin", "Diego Alvarez", "Hana Kim", "Omar Haddad", "Freya Lund", "Tomas Silva"];
function ordersPage(page) {
    const perPage = 8;
    const orders = [];
    for (let i = 0; i < perPage; i++) {
        const n = (page - 1) * perPage + i;
        const id = `A-${7000 + ((n * 37) % 900) + n}`;
        orders.push({ id, customer: CUSTOMERS[(n * 5) % CUSTOMERS.length], total: (19.5 + ((n * 13) % 170)).toFixed(2), status: n % 3 === 0 ? "Shipped" : n % 3 === 1 ? "Processing" : "Delivered" });
    }
    // The order a task looks for lives on page 4.
    if (page === 4) orders[5] = { id: "A-7731", customer: "Beatriz Okafor", total: "212.40", status: "Processing" };
    return { page, pages: 6, orders };
}

function send(res, status, body, type = "application/json; charset=utf-8") {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
    return new Promise((resolve) => {
        let data = "";
        req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
        req.on("end", () => {
            if (!data) return resolve({});
            try { resolve(JSON.parse(data)); } catch {
                // Plain HTML form posts (application/x-www-form-urlencoded).
                resolve(Object.fromEntries(new URLSearchParams(data)));
            }
        });
    });
}

async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const p = decodeURIComponent(url.pathname);

    if (p === "/_live" || p === "/_live/") return send(res, 200, fs.readFileSync(LIVE_PAGE), TYPES[".html"]);
    if (p === "/_live/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        for (const event of liveEvents) res.write(`data: ${JSON.stringify(event)}\n\n`); // catch up a late viewer
        liveClients.add(res);
        req.on("close", () => liveClients.delete(res));
        return;
    }
    if (p === "/_live/event" && req.method === "POST") { pushLive({ ...(await readBody(req)), t: Date.now() }); return send(res, 200, { ok: true }); }
    if (p === "/api/reset" && req.method === "POST") { reset(); return send(res, 200, { ok: true }); }
    if (p === "/api/state") return send(res, 200, state);
    if (p.startsWith("/api/record/") && req.method === "POST") {
        const collection = p.slice("/api/record/".length).replace(/[^\w-]/g, "");
        const body = await readBody(req);
        counter++;
        const list = (state[collection] ||= []);
        const ref = `${REF_PREFIX[collection] ?? "REF"}-${4100 + list.length + 1}`;
        const record = { ...body, _id: counter, _ref: ref, _host: req.headers.host, _t: Date.now() };
        list.push(record);
        return send(res, 200, { ok: true, id: counter, ref });
    }
    if (p === "/api/orders") {
        const page = Math.min(6, Math.max(1, Number(url.searchParams.get("page")) || 1));
        return setTimeout(() => send(res, 200, ordersPage(page)), 350);
    }
    if (p === "/api/slow") {
        const ms = Math.min(15000, Number(url.searchParams.get("ms")) || 1000);
        return setTimeout(() => send(res, 200, { ok: true }), ms);
    }
    if (p.startsWith("/api/")) return send(res, 404, { error: "unknown api" });

    // Static files. /spa/* is a single-page app: every path serves its index.html.
    let file = path.normalize(path.join(SITES, p));
    if (!file.startsWith(SITES)) return send(res, 403, "forbidden", "text/plain");
    if (p.startsWith("/spa/") || p === "/spa") file = path.join(SITES, "spa", "index.html");
    try {
        if (fs.statSync(file).isDirectory()) {
            if (!p.endsWith("/")) { res.writeHead(301, { Location: p + "/" + url.search }); return res.end(); }
            file = path.join(file, "index.html");
        }
        const data = fs.readFileSync(file);
        return send(res, 200, data, TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream");
    } catch {
        return send(res, 404, "<h1>404 Not found</h1>", "text/html; charset=utf-8");
    }
}

/** Starts the server on 127.0.0.1 and ::1. Resolves to { port, siteA, siteB, close() }. */
function startServer(port = DEFAULT_PORT) {
    const listen = (host) => new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            handle(req, res).catch((e) => send(res, 500, { error: String(e) }));
        });
        server.once("error", reject);
        server.listen(port, host, () => resolve(server));
    });
    return (async () => {
        const servers = [await listen("127.0.0.1")];
        try { servers.push(await listen("::1")); } catch { /* no IPv6 loopback: localhost still resolves to 127.0.0.1 */ }
        return {
            port,
            siteA: `http://localhost:${port}`,
            siteB: `http://127.0.0.1:${port}`,
            close: () => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
        };
    })();
}

module.exports = { startServer, DEFAULT_PORT };

if (require.main === module) {
    const port = Number(process.argv[2]) || DEFAULT_PORT;
    startServer(port).then((s) => console.log(`Test sites: ${s.siteA}/  (second site: ${s.siteB}/)`));
}
