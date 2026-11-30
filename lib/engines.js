// The queries each lane runs. Every engine answers the same question:
//
//   "the <limit> records tagged <tag> whose number is just above (or below) X, that this visitor may read"
//
// and returns the same full record JSON. A visitor at level L may read the records at level L or below.
//   DDBD        the visitor signs in, and DDBD itself applies the access rule.
//   PostgreSQL  the app adds the access rule to the query (level <= L).
//   MongoDB     the same, in a find() or an aggregation.
// "typical" is the query an app developer writes. "expert" is the hand-tuned version: one sub-query per
// access level the visitor may read, each taking its first <limit> from its own index run, merged into <limit>.
const { Client } = require("pg");
const { MongoClient } = require("mongodb");
const C = require("../config");
const P = require("./procs");

// records per query: the screen's choices, 50 by default (1000 is DDBD's largest page)
const LIMIT = C.PAGE;
const LIMITS = [10, 50, 100, 500, 1000];
const lim = (n) => (LIMITS.includes(Number(n)) ? Number(n) : LIMIT);
const lvl2 = (l) => String(l).padStart(2, "0");
const levelsUpTo = (L) => C.LEVELS.map((l) => l.level).filter((l) => l <= L);

// ---------- DDBD ----------

// The getRecords body, the same over HTTP and over the socket. Public (level 0): the query names level 00, which
// DDBD answers with no sign-in, no session lookup and no per-record check (DDBD 0.4.3 or newer).
const PUBLIC = 0;
const ddbdBody = ({ tag, cond, x, limit, level }) => ({
    query: {
        collection: level === PUBLIC ? { name: C.COLLECTION, access_level: "00" } : C.COLLECTION,
        tag,
        index: { name: "num", condition: cond === "lt" ? "<" : ">", value: x },
    },
    fetch: cond === "lt" ? { limit: lim(limit), ascending: false } : { limit: lim(limit) },
});

function ddbd() {
    let call;
    const tokens = {};
    async function token(level, fresh) {
        if (!tokens[level] || fresh) tokens[level] = (await call("login", C.visitor(level))).token;
        return tokens[level];
    }
    const body = ddbdBody;
    return {
        db: "ddbd",
        variant: "ddbd",
        async open() {
            call = P.ddbdClient();
            for (const { level } of C.LEVELS) await token(level);
        },
        async close() {},
        async query(q) {
            if (q.level === PUBLIC) return (await call("getRecords", body(q))).list; // no token
            try {
                return (await call("getRecords", body(q), await token(q.level))).list;
            } catch (e) {
                if (e.code !== "UNAUTHORIZED") throw e;
                return (await call("getRecords", body(q), await token(q.level, true))).list;
            }
        },
        describe({ tag, cond, level, limit }) {
            const n = lim(limit);
            const asc = cond === "lt" ? `, "ascending": false` : "";
            return {
                lang: "json",
                note:
                    level === PUBLIC
                        ? "Public records: no sign-in, no token. DDBD checks no session and no record, like the others."
                        : `Signed in as ${C.visitor(level).username} (level ${lvl2(level)}). DDBD checks the session and each record's access itself.`,
                text: [
                    `POST /v1/getRecords`,
                    `{`,
                    `  "query": {`,
                    level === PUBLIC ? `    "collection": { "name": "${C.COLLECTION}", "access_level": "00" },` : `    "collection": "${C.COLLECTION}",`,
                    `    "tag": "${tag}",`,
                    `    "index": { "name": "num", "condition": "${cond === "lt" ? "<" : ">"}", "value": X }`,
                    `  },`,
                    `  "fetch": { "limit": ${n}${asc} }`,
                    `}`,
                ].join("\n"),
            };
        },
    };
}

// DDBD over its socket (DDBD 0.4.2 or newer): no HTTP, one connection per visitor, signed in once, the way an
// app server holds a PostgreSQL or MongoDB connection. DDBD still applies the access rule itself.
function ddbdOverSocket() {
    const { ddbdSocket } = require("./ddbdsocket");
    const conns = {};
    return {
        db: "ddbd",
        variant: "socket",
        async open() {
            for (const { level } of C.LEVELS) {
                // public records need no sign-in: that connection stays signed out
                conns[level] = ddbdSocket(C.PORTS.ddbdSocket, level === PUBLIC ? null : C.visitor(level));
                await conns[level].ready;
            }
        },
        async close() {
            for (const c of Object.values(conns)) c.close();
        },
        async query(q) {
            return (await conns[q.level].send("getRecords", ddbdBody(q))).list;
        },
        describe({ tag, cond, level, limit }) {
            const n = lim(limit);
            const asc = cond === "lt" ? `, "ascending": false` : "";
            return {
                lang: "json",
                note:
                    level === PUBLIC
                        ? "One line on DDBD's socket, on a connection that never signed in: public records need no session. DDBD checks no session and no record, like the others."
                        : `One line on DDBD's socket, on a connection signed in once as ${C.visitor(level).username}. No HTTP; DDBD checks the session and each record's access itself.`,
                text: [
                    `{"method": "getRecords", "body": {`,
                    `  "query": {`,
                    level === PUBLIC ? `    "collection": { "name": "${C.COLLECTION}", "access_level": "00" },` : `    "collection": "${C.COLLECTION}",`,
                    `    "tag": "${tag}",`,
                    `    "index": { "name": "num", "condition": "${cond === "lt" ? "<" : ">"}", "value": X }`,
                    `  },`,
                    `  "fetch": { "limit": ${n}${asc} }`,
                    `}}`,
                ].join("\n"),
            };
        },
    };
}

// ---------- PostgreSQL ----------

// Public records (level 0): one plain query with level = 0, the same in both lanes (nothing to merge)
function pgPublicSql(cond, n) {
    const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
    return `SELECT doc FROM records WHERE tag = $1 AND level = 0 AND num ${op} $2 ORDER BY num${dir} LIMIT ${n}`;
}

function pgTypicalSql(cond, n) {
    const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
    return `SELECT doc FROM records WHERE tag = $1 AND level <= $2 AND num ${op} $3 ORDER BY num${dir} LIMIT ${n}`;
}

function pgExpertSql(cond, L, n) {
    const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
    const branch = (l) =>
        `(SELECT num, doc FROM records WHERE tag = $1 AND level = ${l} AND num ${op} $2 ORDER BY num${dir} LIMIT ${n})`;
    return `SELECT doc FROM (${levelsUpTo(L).map(branch).join(" UNION ALL ")}) AS readable ORDER BY num${dir} LIMIT ${n}`;
}

function postgres(variant) {
    let db;
    return {
        db: "pg",
        variant,
        async open() {
            db = new Client({ connectionString: P.pgUrl() });
            await db.connect();
        },
        async close() {
            if (db) await db.end().catch(() => {});
        },
        async query({ tag, cond, x, level, limit }) {
            const n = lim(limit);
            // a prepared statement per query shape, the limit included
            const r =
                level === PUBLIC
                    ? await db.query({ name: `pub_${cond}_${n}`, text: pgPublicSql(cond, n), values: [tag, x] })
                    : variant === "typical"
                    ? await db.query({ name: `typ_${cond}_${n}`, text: pgTypicalSql(cond, n), values: [tag, level, x] })
                    : await db.query({ name: `exp_${cond}_${level}_${n}`, text: pgExpertSql(cond, level, n), values: [tag, x] });
            return r.rows.map((row) => row.doc);
        },
        describe({ tag, cond, level, limit }) {
            const n = lim(limit);
            const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
            if (level === PUBLIC) {
                return {
                    lang: "sql",
                    note: "Public records: one plain query on level 0. No access rule to add.",
                    text: [
                        `SELECT doc FROM records`,
                        `WHERE tag = '${tag}'`,
                        `  AND level = 0   -- public records`,
                        `  AND num ${op} X`,
                        `ORDER BY num${dir}`,
                        `LIMIT ${n};`,
                    ].join("\n"),
                };
            }
            if (variant === "typical") {
                return {
                    lang: "sql",
                    note: "The app adds the access rule (level <= visitor's level) to every query.",
                    text: [
                        `SELECT doc FROM records`,
                        `WHERE tag = '${tag}'`,
                        `  AND level <= ${level}   -- access rule, added by the app`,
                        `  AND num ${op} X`,
                        `ORDER BY num${dir}`,
                        `LIMIT ${n};`,
                    ].join("\n"),
                };
            }
            const lines = [`SELECT doc FROM (`];
            levelsUpTo(level).forEach((l, k) => {
                if (k) lines.push(`  UNION ALL`);
                lines.push(
                    `  (SELECT num, doc FROM records`,
                    `   WHERE tag = '${tag}' AND level = ${l} AND num ${op} X`,
                    `   ORDER BY num${dir} LIMIT ${n})`,
                );
            });
            lines.push(`) AS readable`, `ORDER BY num${dir}`, `LIMIT ${n};`);
            return {
                lang: "sql",
                note: "One sub-query per access level the visitor may read, merged. The app must know every level in use.",
                text: lines.join("\n"),
            };
        },
    };
}

// ---------- MongoDB ----------

function mongo(variant) {
    let client, col;
    const match = (tag, cond, x, level) => ({ tag, level, num: cond === "lt" ? { $lt: x } : { $gt: x } });
    return {
        db: "mongo",
        variant,
        async open() {
            client = new MongoClient(P.mongoUrl(), { maxPoolSize: 1, minPoolSize: 1 });
            await client.connect();
            col = client.db("bench").collection("records");
        },
        async close() {
            if (client) await client.close().catch(() => {});
        },
        async query({ tag, cond, x, level, limit }) {
            const n = lim(limit);
            const sort = { num: cond === "lt" ? -1 : 1 };
            let rows;
            if (level === PUBLIC || variant === "typical") {
                rows = await col
                    .find(match(tag, cond, x, level === PUBLIC ? 0 : { $lte: level }), { projection: { _id: 0, doc: 1 } })
                    .sort(sort)
                    .limit(n)
                    .toArray();
            } else {
                const branch = (l) => [{ $match: match(tag, cond, x, l) }, { $sort: sort }, { $limit: n }];
                const [first, ...rest] = levelsUpTo(level);
                const pipeline = [
                    ...branch(first),
                    ...rest.map((l) => ({ $unionWith: { coll: "records", pipeline: branch(l) } })),
                    { $sort: sort },
                    { $limit: n },
                    { $project: { _id: 0, doc: 1 } },
                ];
                rows = await col.aggregate(pipeline).toArray();
            }
            return rows.map((r) => r.doc);
        },
        describe({ tag, cond, level, limit }) {
            const n = lim(limit);
            const [op, s] = cond === "lt" ? ["$lt", -1] : ["$gt", 1];
            if (level === PUBLIC) {
                return {
                    lang: "js",
                    note: "Public records: one plain query on level 0. No access rule to add.",
                    text: [
                        `db.records.find(`,
                        `  { tag: "${tag}",`,
                        `    level: 0,   // public records`,
                        `    num: { ${op}: X } },`,
                        `  { _id: 0, doc: 1 }`,
                        `).sort({ num: ${s} }).limit(${n})`,
                    ].join("\n"),
                };
            }
            if (variant === "typical") {
                return {
                    lang: "js",
                    note: "The app adds the access rule (level <= visitor's level) to every query.",
                    text: [
                        `db.records.find(`,
                        `  { tag: "${tag}",`,
                        `    level: { $lte: ${level} },   // access rule, added by the app`,
                        `    num: { ${op}: X } },`,
                        `  { _id: 0, doc: 1 }`,
                        `).sort({ num: ${s} }).limit(${n})`,
                    ].join("\n"),
                };
            }
            const [first, ...rest] = levelsUpTo(level);
            const lines = [
                `db.records.aggregate([`,
                `  { $match: { tag: "${tag}", level: ${first}, num: { ${op}: X } } },`,
                `  { $sort: { num: ${s} } }, { $limit: ${n} },`,
            ];
            for (const l of rest) {
                lines.push(
                    `  { $unionWith: { coll: "records", pipeline: [`,
                    `    { $match: { tag: "${tag}", level: ${l}, num: { ${op}: X } } },`,
                    `    { $sort: { num: ${s} } }, { $limit: ${n} } ] } },`,
                );
            }
            lines.push(`  { $sort: { num: ${s} } }, { $limit: ${n} },`, `  { $project: { _id: 0, doc: 1 } }`, `])`);
            return {
                lang: "js",
                note: "One pipeline branch per access level the visitor may read, merged. The app must know every level in use.",
                text: lines.join("\n"),
            };
        },
    };
}

function make(db, variant) {
    if (db === "ddbd") return variant === "socket" ? ddbdOverSocket() : ddbd();
    if (db === "pg") return postgres(variant);
    if (db === "mongo") return mongo(variant);
    throw new Error("unknown database " + db);
}

const NAMES = { ddbd: "DDBD", pg: "PostgreSQL", mongo: "MongoDB" };

module.exports = { make, NAMES, LIMIT, LIMITS, lim, PUBLIC };
