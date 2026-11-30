// The queries each lane runs. Every engine answers the same question:
//
//   "the 50 records tagged <tag> whose number is just above (or below) X, that this visitor may read"
//
// and returns the same full record JSON. A visitor at level L may read the records at level L or below.
//   DDBD        the visitor signs in, and DDBD itself applies the access rule.
//   PostgreSQL  the app adds the access rule to the query (level <= L).
//   MongoDB     the same, in a find() or an aggregation.
// "typical" is the query an app developer writes. "expert" is the hand-tuned version: one sub-query per
// access level the visitor may read, each taking its first 50 from its own index run, merged into 50.
const { Client } = require("pg");
const { MongoClient } = require("mongodb");
const C = require("../config");
const P = require("./procs");

const LIMIT = C.PAGE;
const lvl2 = (l) => String(l).padStart(2, "0");
const levelsUpTo = (L) => C.LEVELS.map((l) => l.level).filter((l) => l <= L);

// ---------- DDBD ----------

// The getRecords body, the same over HTTP and over the socket.
const ddbdBody = ({ tag, cond, x }) => ({
    query: {
        collection: C.COLLECTION,
        tag,
        index: { name: "num", condition: cond === "lt" ? "<" : ">", value: x },
    },
    fetch: cond === "lt" ? { limit: LIMIT, ascending: false } : { limit: LIMIT },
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
            try {
                return (await call("getRecords", body(q), await token(q.level))).list;
            } catch (e) {
                if (e.code !== "UNAUTHORIZED") throw e;
                return (await call("getRecords", body(q), await token(q.level, true))).list;
            }
        },
        describe({ tag, cond, level }) {
            const asc = cond === "lt" ? `, "ascending": false` : "";
            return {
                lang: "json",
                note: `Signed in as ${C.visitor(level).username} (level ${lvl2(level)}). DDBD applies the access rule itself.`,
                text: [
                    `POST /v1/getRecords`,
                    `{`,
                    `  "query": {`,
                    `    "collection": "${C.COLLECTION}",`,
                    `    "tag": "${tag}",`,
                    `    "index": { "name": "num", "condition": "${cond === "lt" ? "<" : ">"}", "value": X }`,
                    `  },`,
                    `  "fetch": { "limit": ${LIMIT}${asc} }`,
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
                conns[level] = ddbdSocket(C.PORTS.ddbdSocket, C.visitor(level));
                await conns[level].ready;
            }
        },
        async close() {
            for (const c of Object.values(conns)) c.close();
        },
        async query(q) {
            return (await conns[q.level].send("getRecords", ddbdBody(q))).list;
        },
        describe({ tag, cond, level }) {
            const asc = cond === "lt" ? `, "ascending": false` : "";
            return {
                lang: "json",
                note: `One line on DDBD's socket, on a connection signed in once as ${C.visitor(level).username}. No HTTP; DDBD applies the access rule itself.`,
                text: [
                    `{"method": "getRecords", "body": {`,
                    `  "query": {`,
                    `    "collection": "${C.COLLECTION}",`,
                    `    "tag": "${tag}",`,
                    `    "index": { "name": "num", "condition": "${cond === "lt" ? "<" : ">"}", "value": X }`,
                    `  },`,
                    `  "fetch": { "limit": ${LIMIT}${asc} }`,
                    `}}`,
                ].join("\n"),
            };
        },
    };
}

// ---------- PostgreSQL ----------

function pgTypicalSql(cond) {
    const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
    return `SELECT doc FROM records WHERE tag = $1 AND level <= $2 AND num ${op} $3 ORDER BY num${dir} LIMIT ${LIMIT}`;
}

function pgExpertSql(cond, L) {
    const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
    const branch = (l) =>
        `(SELECT num, doc FROM records WHERE tag = $1 AND level = ${l} AND num ${op} $2 ORDER BY num${dir} LIMIT ${LIMIT})`;
    return `SELECT doc FROM (${levelsUpTo(L).map(branch).join(" UNION ALL ")}) AS readable ORDER BY num${dir} LIMIT ${LIMIT}`;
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
        async query({ tag, cond, x, level }) {
            const r =
                variant === "typical"
                    ? await db.query({ name: `typ_${cond}`, text: pgTypicalSql(cond), values: [tag, level, x] })
                    : await db.query({ name: `exp_${cond}_${level}`, text: pgExpertSql(cond, level), values: [tag, x] });
            return r.rows.map((row) => row.doc);
        },
        describe({ tag, cond, level }) {
            const [op, dir] = cond === "lt" ? ["<", " DESC"] : [">", ""];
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
                        `LIMIT ${LIMIT};`,
                    ].join("\n"),
                };
            }
            const lines = [`SELECT doc FROM (`];
            levelsUpTo(level).forEach((l, k) => {
                if (k) lines.push(`  UNION ALL`);
                lines.push(
                    `  (SELECT num, doc FROM records`,
                    `   WHERE tag = '${tag}' AND level = ${l} AND num ${op} X`,
                    `   ORDER BY num${dir} LIMIT ${LIMIT})`,
                );
            });
            lines.push(`) AS readable`, `ORDER BY num${dir}`, `LIMIT ${LIMIT};`);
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
        async query({ tag, cond, x, level }) {
            const sort = { num: cond === "lt" ? -1 : 1 };
            let rows;
            if (variant === "typical") {
                rows = await col
                    .find(match(tag, cond, x, { $lte: level }), { projection: { _id: 0, doc: 1 } })
                    .sort(sort)
                    .limit(LIMIT)
                    .toArray();
            } else {
                const branch = (l) => [{ $match: match(tag, cond, x, l) }, { $sort: sort }, { $limit: LIMIT }];
                const [first, ...rest] = levelsUpTo(level);
                const pipeline = [
                    ...branch(first),
                    ...rest.map((l) => ({ $unionWith: { coll: "records", pipeline: branch(l) } })),
                    { $sort: sort },
                    { $limit: LIMIT },
                    { $project: { _id: 0, doc: 1 } },
                ];
                rows = await col.aggregate(pipeline).toArray();
            }
            return rows.map((r) => r.doc);
        },
        describe({ tag, cond, level }) {
            const [op, s] = cond === "lt" ? ["$lt", -1] : ["$gt", 1];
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
                        `).sort({ num: ${s} }).limit(${LIMIT})`,
                    ].join("\n"),
                };
            }
            const [first, ...rest] = levelsUpTo(level);
            const lines = [
                `db.records.aggregate([`,
                `  { $match: { tag: "${tag}", level: ${first}, num: { ${op}: X } } },`,
                `  { $sort: { num: ${s} } }, { $limit: ${LIMIT} },`,
            ];
            for (const l of rest) {
                lines.push(
                    `  { $unionWith: { coll: "records", pipeline: [`,
                    `    { $match: { tag: "${tag}", level: ${l}, num: { ${op}: X } } },`,
                    `    { $sort: { num: ${s} } }, { $limit: ${LIMIT} } ] } },`,
                );
            }
            lines.push(`  { $sort: { num: ${s} } }, { $limit: ${LIMIT} },`, `  { $project: { _id: 0, doc: 1 } }`, `])`);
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

module.exports = { make, NAMES, LIMIT };
