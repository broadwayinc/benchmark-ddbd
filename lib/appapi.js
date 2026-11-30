// The app server of serverless mode. A browser cannot talk to PostgreSQL or MongoDB, so a real app puts a server in
// between: the client signs in to it, and for every query the server checks the session, adds the access rule and
// asks the database. This is that server, as small as it can be. DDBD can go through it too (over DDBD's socket),
// so the race can compare every database through the same app server, or DDBD called directly by the page.
//
//   POST /app/v1/login     {username, password}               -> {token}
//   POST /app/v1/records   {lane, db, tag, cond, x, limit}  + Bearer  -> {list: [records]}
// db is "pg", "mongo" or "ddbd". For DDBD the app server uses DDBD's socket (no HTTP), with one connection per
// visitor account, so DDBD applies the access rule itself; for PostgreSQL and MongoDB the app server adds it.
const crypto = require("crypto");
const C = require("../config");
const E = require("./engines");

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            try {
                resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on("error", reject);
    });
}

function send(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
    res.end(text);
}

function appApi() {
    const sessions = new Map(); // sha256(token) -> visitor level
    const engines = {
        // DDBD through the app server: over its socket, one connection per visitor, signed in once
        ddbd: E.make("ddbd", "socket"),
        pg_typical: E.make("pg", "typical"),
        pg_expert: E.make("pg", "expert"),
        mongo_typical: E.make("mongo", "typical"),
        mongo_expert: E.make("mongo", "expert"),
    };
    const hash = (t) => crypto.createHash("sha256").update(t).digest("hex");

    async function handle(req, res, url) {
        if (!url.pathname.startsWith("/app/v1/")) return false;
        if (req.method !== "POST") return send(res, 405, { error: { code: "METHOD", message: "Use POST." } }), true;
        let body;
        try {
            body = await readBody(req);
        } catch {
            return send(res, 400, { error: { code: "INVALID_REQUEST", message: "The body is not JSON." } }), true;
        }
        if (url.pathname === "/app/v1/login") {
            const v = C.LEVELS.map((l) => ({ level: l.level, ...C.visitor(l.level) })).find((v) => v.username === body.username && v.password === body.password);
            if (!v) return send(res, 401, { error: { code: "UNAUTHORIZED", message: "Wrong username or password." } }), true;
            const token = crypto.randomBytes(24).toString("base64url");
            sessions.set(hash(token), v.level);
            return send(res, 200, { token }), true;
        }
        if (url.pathname === "/app/v1/records") {
            const auth = req.headers.authorization || "";
            const level = sessions.get(hash(auth.replace(/^Bearer /, "")));
            if (level === undefined) return send(res, 401, { error: { code: "UNAUTHORIZED", message: "Sign in first." } }), true;
            const engine =
                body.db === "ddbd" ? engines.ddbd : engines[`${body.db === "mongo" ? "mongo" : "pg"}_${body.lane === "expert" ? "expert" : "typical"}`];
            try {
                // the access rule comes from the session, never from the client
                const list = await engine.query({ tag: String(body.tag), cond: body.cond === "lt" ? "lt" : "gt", x: Number(body.x), level, limit: body.limit });
                return send(res, 200, { list }), true;
            } catch (e) {
                return send(res, 500, { error: { code: "INTERNAL", message: e.message } }), true;
            }
        }
        return send(res, 404, { error: { code: "NOT_FOUND", message: "No such method." } }), true;
    }

    return {
        handle,
        async open() {
            for (const e of Object.values(engines)) await e.open();
        },
        async close() {
            for (const e of Object.values(engines)) await e.close();
        },
    };
}

module.exports = { appApi };
