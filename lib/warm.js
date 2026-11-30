// Before anything is measured, every database reads its whole data set once, through the same indexes
// the benchmark query uses, so all three answer from memory (each has the same cache size, config.CACHE_MB).
const { Client } = require("pg");
const { MongoClient } = require("mongodb");
const C = require("../config");
const P = require("./procs");

async function warmDdbd() {
    // As the loader (level 99, reads everything): every tag's records in number order, a page of 1000
    // at a time. This reads the tag + number keys and every record body.
    const call = P.ddbdClient();
    const { token } = await call("login", C.LOADER);
    let n = 0;
    for (const tag of C.TAGS) {
        let start_key = null;
        for (;;) {
            const out = await call(
                "getRecords",
                {
                    query: { collection: C.COLLECTION, tag, index: { name: "num", condition: ">", value: 0 } },
                    fetch: { limit: 1000, start_key },
                },
                token,
            );
            n += out.list.length;
            if (out.end_of_list || !out.list.length) break;
            start_key = out.start_key;
        }
    }
    return n;
}

async function warmPostgres() {
    // Index scans (not a sequential scan, which PostgreSQL reads through a small ring buffer that does not
    // stay in the cache): every row through the (tag, num, level) index with its record, then the
    // (tag, level, num) index on its own.
    const db = new Client({ connectionString: P.pgUrl() });
    await db.connect();
    await db.query("SET enable_seqscan = off");
    await db.query("SET enable_bitmapscan = off");
    await db.query("SET enable_sort = off");
    const a = await db.query("SELECT count(*)::int AS n, sum(length(doc::text))::bigint AS b FROM (SELECT doc FROM records ORDER BY tag, num, level) t");
    await db.query("SELECT sum(num) FROM (SELECT num FROM records ORDER BY tag, level, num) t");
    await db.end();
    return a.rows[0].n;
}

async function warmMongo() {
    const client = new MongoClient(P.mongoUrl());
    await client.connect();
    const col = client.db("bench").collection("records");
    const [r] = await col
        .aggregate([{ $match: { tag: { $gte: "" } } }, { $group: { _id: null, n: { $sum: 1 }, b: { $sum: { $strLenBytes: "$doc.data.name" } } } }], {
            hint: { tag: 1, num: 1, level: 1 },
        })
        .toArray();
    await col
        .aggregate([{ $match: { tag: { $gte: "" } } }, { $project: { _id: 0, tag: 1, level: 1, num: 1 } }, { $group: { _id: null, s: { $sum: "$num" } } }], {
            hint: { tag: 1, level: 1, num: 1 },
        })
        .toArray();
    await client.close();
    return r ? r.n : 0;
}

async function warmAll(log = console.log) {
    const fmt = (n) => n.toLocaleString("en-US");
    for (const [name, fn] of [
        ["DDBD", warmDdbd],
        ["PostgreSQL", warmPostgres],
        ["MongoDB", warmMongo],
    ]) {
        const t0 = Date.now();
        const n = await fn();
        log(`${name.padEnd(11)} read ${fmt(n)} records into memory in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
}

module.exports = { warmAll };
