// npm start
//
// Starts DDBD, PostgreSQL and MongoDB (if they are not running yet), opens one connection per lane, and
// serves the benchmark screen on http://localhost:5173.
//
//   GET  /api/info                              data set, versions, indexes
//   GET  /api/describe?tag&cond&level           the exact query each lane will send
//   GET  /api/run?tag&cond&level&count&typical&expert
//                                               runs the race, streamed as server-sent events
//   POST /api/stop                              stops the race in progress
const fs = require("fs");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");
const C = require("./config");
const P = require("./lib/procs");
const E = require("./lib/engines");
const { warmAll } = require("./lib/warm");
const { appApi } = require("./lib/appapi");

const PUBLIC = path.join(__dirname, "public");
const MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".png": "image/png",
    ".ico": "image/x-icon",
};
const WARMUP = 20;
const FLUSH_MS = 40;

let engines = {};
let info = null;
let current = null; // the race in progress: { cancel(), done: Promise }

function mulberry32(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);

function params(url) {
    const q = url.searchParams;
    const tag = C.TAGS.includes(q.get("tag")) ? q.get("tag") : C.TAGS[0];
    const cond = q.get("cond") === "lt" ? "lt" : "gt";
    const levels = C.LEVELS.map((l) => l.level);
    const level = levels.includes(Number(q.get("level"))) ? Number(q.get("level")) : levels[1];
    const count = Math.max(10, Math.min(5000, Number(q.get("count")) || 500));
    const typical = q.get("typical") === "mongo" ? "mongo" : "pg";
    const expert = q.get("expert") === "mongo" ? "mongo" : "pg";
    // Server mode: how the benchmark server reaches DDBD, its socket (the default) or HTTP
    const ddbd = q.get("ddbd") === "http" ? "http" : "socket";
    const limit = E.lim(q.get("limit"));
    return { tag, cond, level, count, typical, expert, ddbd, limit };
}

function describe({ tag, cond, level, limit }) {
    const out = {};
    for (const [key, e] of Object.entries(engines)) out[key] = e.describe({ tag, cond, level, limit });
    return out;
}

async function race(p, send, isCancelled) {
    const lanes = [
        { key: "ddbd", engine: p.ddbd === "http" ? engines.ddbd : engines.ddbd_socket },
        { key: "typical", engine: engines[`${p.typical}_typical`] },
        { key: "expert", engine: engines[`${p.expert}_expert`] },
    ];
    const rnd = mulberry32((Date.now() ^ (Math.random() * 2 ** 31)) >>> 0);
    const xs = Array.from({ length: p.count }, () => 1 + Math.floor(rnd() * 1_000_000_000));

    // Warm-up, not timed: the same kind of query a few times on every lane.
    send("phase", { phase: "warming" });
    for (let i = 0; i < WARMUP; i++) {
        for (const l of lanes) await l.engine.query({ tag: p.tag, cond: p.cond, level: p.level, limit: p.limit, x: 1 + Math.floor(rnd() * 1e9) });
    }
    if (isCancelled()) return;

    const ids = lanes.map(() => new Array(p.count));
    const buffers = lanes.map(() => []);
    const flush = () => {
        buffers.forEach((b, k) => {
            if (b.length) send("batch", { lane: lanes[k].key, items: b.splice(0) });
        });
    };
    const timer = setInterval(flush, FLUSH_MS);
    send("phase", { phase: "running", count: p.count });

    // The lanes take turns, as in npm run bench: each X goes to the three lanes one after another, the first lane
    // changing every round, so no database competes with another for the machine and a slower moment reaches all
    // of them alike. Each lane's clock is its own: the sum of its own query times.
    const times = lanes.map(() => []);
    const rows = lanes.map(() => 0);
    const own = lanes.map(() => 0);
    for (let i = 0; i < p.count && !isCancelled(); i++) {
        for (let r = 0; r < lanes.length; r++) {
            const k = (i + r) % lanes.length;
            const s = performance.now();
            const docs = await lanes[k].engine.query({ tag: p.tag, cond: p.cond, level: p.level, limit: p.limit, x: xs[i] });
            const ms = performance.now() - s;
            times[k].push(ms);
            rows[k] += docs.length;
            own[k] += ms;
            ids[k][i] = docs.map((d) => d.record_id).join(",");
            buffers[k].push({
                i,
                x: xs[i],
                ms: +ms.toFixed(3),
                t: +own[k].toFixed(1),
                // the page shows a few records per query: the first 20 and the count, so large pages do not
                // cost the server time in the middle of the race (every record is still checked below)
                n: docs.length,
                rows: docs.slice(0, 20).map((d) => [d.data.num, d.collection.access_level, d.data.name, d.record_id]),
            });
        }
    }
    const results = lanes.map((l, k) => {
        const sorted = [...times[k]].sort((a, b) => a - b);
        return {
            lane: l.key,
            db: l.engine.db,
            variant: l.engine.variant,
            queries: times[k].length,
            rows: rows[k],
            wall_ms: own[k],
            median_ms: quantile(sorted, 0.5),
            p95_ms: quantile(sorted, 0.95),
            mean_ms: times[k].reduce((a, b) => a + b, 0) / (times[k].length || 1),
        };
    });
    flush();
    // finished in the order of their own total time
    if (!isCancelled()) for (const st of [...results].sort((a, b) => a.wall_ms - b.wall_ms)) send("lane-done", st);
    clearInterval(timer);
    flush();
    if (isCancelled()) return;

    // Every answer checked against DDBD's: the same records in the same order.
    const mismatches = {};
    for (let k = 1; k < lanes.length; k++) {
        let bad = 0;
        for (let i = 0; i < p.count; i++) bad += ids[k][i] !== ids[0][i];
        mismatches[lanes[k].key] = bad;
    }
    send("done", { params: p, lanes: results, mismatches });
}

async function handleRun(req, res, url) {
    if (current) {
        current.cancel();
        await current.done.catch(() => {});
    }
    const p = params(url);
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
    });
    res.socket && res.socket.setNoDelay(true);
    let cancelled = false;
    const send = (event, data) => {
        if (!cancelled) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const me = {
        cancel() {
            cancelled = true;
        },
    };
    req.on("close", () => (cancelled = true));
    me.done = (async () => {
        try {
            send("start", { params: p, describe: describe(p) });
            await race(p, send, () => cancelled);
        } catch (e) {
            console.error(e);
            send("failure", { message: e.message });
        } finally {
            if (!cancelled) res.end();
            if (current === me) current = null;
        }
    })();
    current = me;
}

function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.join(PUBLIC, path.normalize(rel));
    if (!file.startsWith(PUBLIC + path.sep)) {
        res.writeHead(400).end("Bad path");
        return;
    }
    fs.readFile(file, (err, body) => {
        if (err) {
            res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
            return;
        }
        res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
        res.end(body);
    });
}

function json(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
    res.end(JSON.stringify(body));
}

async function versions() {
    const v = {};
    try {
        v.ddbd = execFileSync(C.BIN.ddbd, ["--version"], { encoding: "utf8" }).trim().replace(/^ddbd\s*/, "");
    } catch {
        v.ddbd = "?";
    }
    try {
        const db = new (require("pg").Client)({ connectionString: P.pgUrl() });
        await db.connect();
        v.pg = (await db.query("SHOW server_version")).rows[0].server_version;
        await db.end();
    } catch {
        v.pg = "?";
    }
    try {
        const client = new (require("mongodb").MongoClient)(P.mongoUrl());
        await client.connect();
        v.mongo = (await client.db("admin").command({ buildInfo: 1 })).version;
        await client.close();
    } catch {
        v.mongo = "?";
    }
    return v;
}

async function main() {
    const datasetFile = path.join(C.DATA, "dataset.json");
    if (!fs.existsSync(datasetFile)) throw new Error(`No data set in ${C.DATA}. Run "npm run setup" first.`);
    const dataset = JSON.parse(fs.readFileSync(datasetFile, "utf8"));

    console.log("Starting the databases...");
    const started = await P.startAll((line) => console.log("  " + line));
    // DDBD 0.4.3 or newer: browser access (cors_origins), the socket the app server and Server mode use (0.4.2),
    // and public records read with no sign-in (0.4.3)
    const dbVersions = await versions();
    const [maj, min, pat] = String(dbVersions.ddbd).split(".").map(Number);
    if (!(maj > 0 || min > 4 || (min === 4 && pat >= 3))) {
        await P.stopAll(started);
        throw new Error(
            `DDBD ${dbVersions.ddbd} is too old for this benchmark: it needs DDBD 0.4.3 or newer (browser access, the socket and public records).\n` +
                `Install it (see "1. Install" in README.md), or point DDBD_BIN at a 0.4.3 build.`,
        );
    }

    P.setWebAdminPassword(C.DDBD_ADMIN_PASSWORD);

    console.log(`Warming each database's cache before measuring (${C.CACHE_MB} MB each; not part of the results):`);
    await warmAll((line) => console.log("  " + line));

    engines = {
        ddbd: E.make("ddbd"),
        ddbd_socket: E.make("ddbd", "socket"),
        pg_typical: E.make("pg", "typical"),
        pg_expert: E.make("pg", "expert"),
        mongo_typical: E.make("mongo", "typical"),
        mongo_expert: E.make("mongo", "expert"),
    };
    for (const e of Object.values(engines)) await e.open();
    const app = appApi();
    await app.open();

    info = {
        records: dataset.records,
        counts: dataset.counts,
        tags: C.TAGS,
        levels: C.LEVELS,
        limit: E.LIMIT,
        limits: E.LIMITS,
        versions: dbVersions,
        // serverless mode: the page signs in to DDBD itself and calls it directly
        ddbd_port: C.PORTS.ddbd,
        ddbd_socket_port: C.PORTS.ddbdSocket,
        visitors: C.LEVELS.map((l) => ({ level: l.level, ...C.visitor(l.level) })),
        collection: C.COLLECTION,
        cache_mb: C.CACHE_MB,
        indexes: { pg: dataset.pg_indexes, mongo: dataset.mongo_indexes.map((k) => `db.records.createIndex(${JSON.stringify(k).replace(/"/g, "")})`) },
        machine: { cpus: require("os").cpus().length, cpu: (require("os").cpus()[0] || {}).model, memory_gb: Math.round(require("os").totalmem() / 2 ** 30) },
    };

    const server = http.createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/api/info") return json(res, 200, info);
        if (url.pathname === "/api/describe") return json(res, 200, describe(params(url)));
        if (url.pathname === "/api/run") return void handleRun(req, res, url);
        if (url.pathname.startsWith("/app/v1/")) return void app.handle(req, res, url);
        if (url.pathname === "/api/stop" && req.method === "POST") {
            if (current) current.cancel();
            return json(res, 200, { stopped: true });
        }
        if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "Method not allowed" });
        serveStatic(req, res, url);
    });
    server.listen(C.PORTS.web, () => {
        console.log(`\nBenchmark screen: http://localhost:${C.PORTS.web}`);
        console.log(`DDBD Web Admin:   http://127.0.0.1:${C.PORTS.ddbd}  (password: ${C.DDBD_ADMIN_PASSWORD})`);
        console.log("Press Ctrl+C to stop the screen and the databases it started.");
    });

    let stopping = false;
    const stop = async () => {
        if (stopping) return;
        stopping = true;
        console.log("\nStopping...");
        if (current) current.cancel();
        server.close();
        for (const e of Object.values(engines)) await e.close();
        await app.close();
        await P.stopAll(started);
        process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
}

main().catch((e) => {
    console.error("\n" + e.message);
    process.exit(1);
});
