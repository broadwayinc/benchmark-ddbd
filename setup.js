// npm run setup [-- <records>]
//
// Makes the data set and loads the same records into DDBD, PostgreSQL and MongoDB:
//   1. DDBD gets every record through its normal API (postRecords), as the loader user, and answers with
//      the full record JSON it stored. That JSON goes to data/rows.tsv.
//   2. PostgreSQL and MongoDB get the same rows: id, tag, number, access level, and the full record JSON,
//      so all three databases answer a query with the same records, byte for byte after decoding.
//   3. Every database is given the indexes that suit the benchmark query best, then left to settle.
//
// The records are seeded, so every setup makes the same data set.
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { execFileSync } = require("child_process");
const { Client } = require("pg");
const { MongoClient } = require("mongodb");
const C = require("./config");
const P = require("./lib/procs");

const N = Number(process.argv[2] || C.RECORDS);
const ROWS = path.join(C.DATA, "rows.tsv");
const lvl2 = (l) => String(l).padStart(2, "0");

function mulberry32(seed) {
    return function () {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// N records: a unique random number from 1 to 1,000,000,000, one tag out of ten (A to J), and an access
// level drawn by the shares in config.LEVELS.
function* records() {
    const rnd = mulberry32(42);
    const seen = new Set();
    const cuts = [];
    let acc = 0;
    for (const { level, share } of C.LEVELS) cuts.push([(acc += share), level]);
    for (let i = 1; i <= N; i++) {
        let num;
        do num = 1 + Math.floor(rnd() * 1_000_000_000);
        while (seen.has(num));
        seen.add(num);
        const tag = C.TAGS[Math.floor(rnd() * C.TAGS.length)];
        const r = rnd();
        const level = (cuts.find(([c]) => r < c) || cuts[cuts.length - 1])[1];
        yield { i, num, tag, level };
    }
}

const fmt = (n) => n.toLocaleString("en-US");
const secs = (t0) => ((Date.now() - t0) / 1000).toFixed(0) + " s";

async function loadDdbd() {
    const t0 = Date.now();
    fs.rmSync(P.DIR.ddbd, { recursive: true, force: true });
    execFileSync(C.BIN.ddbd, ["init", "--port", String(C.PORTS.ddbd), "--bind", "127.0.0.1", "--data", P.DIR.ddbd], {
        stdio: "ignore",
    });
    await P.startDdbd();
    P.ddbdAdmin(["user", "add", C.LOADER.username, "--level", "99"], C.LOADER.password + "\n");
    for (const { level } of C.LEVELS) {
        const v = C.visitor(level);
        P.ddbdAdmin(["user", "add", v.username, "--level", lvl2(level)], v.password + "\n");
    }

    const out = fs.createWriteStream(ROWS);
    const WORKERS = 4;
    const BATCH = 1000;
    const gen = records();
    let done = 0;
    let lastPrint = Date.now();

    async function worker() {
        const call = P.ddbdClient();
        const { token } = await call("login", C.LOADER);
        for (;;) {
            const batch = [];
            for (let k = 0; k < BATCH; k++) {
                const n = gen.next();
                if (n.done) break;
                batch.push(n.value);
            }
            if (!batch.length) return;
            const items = batch.map((r) => ({
                data: { name: `Item ${r.i}`, num: r.num, tag: r.tag },
                config: {
                    collection: { name: C.COLLECTION, access_level: lvl2(r.level) },
                    index: [{ name: "num", value: r.num }],
                    tags: [r.tag],
                },
            }));
            const res = await call("postRecords", { items }, token);
            if (res.failed && res.failed.length) throw new Error("DDBD refused records: " + JSON.stringify(res.failed[0]));
            let text = "";
            res.list.forEach((rec, k) => {
                const r = batch[k];
                text += `${rec.record_id}\t${r.tag}\t${r.num}\t${r.level}\t${JSON.stringify(rec)}\n`;
            });
            if (!out.write(text)) await new Promise((r) => out.once("drain", r));
            done += batch.length;
            if (Date.now() - lastPrint > 5000) {
                lastPrint = Date.now();
                console.log(`  DDBD       ${fmt(done)} records, ${fmt(Math.round(done / ((Date.now() - t0) / 1000)))}/s`);
            }
        }
    }
    await Promise.all(Array.from({ length: WORKERS }, worker));
    await new Promise((r) => out.end(r));
    console.log(`  DDBD       loaded ${fmt(done)} records in ${secs(t0)}`);
    return (Date.now() - t0) / 1000;
}

async function* rowBatches(size) {
    const rl = readline.createInterface({ input: fs.createReadStream(ROWS), crlfDelay: Infinity });
    let batch = [];
    for await (const line of rl) {
        if (!line) continue;
        const [id, tag, num, level, json] = line.split("\t");
        batch.push({ id, tag, num: Number(num), level: Number(level), json });
        if (batch.length === size) {
            yield batch;
            batch = [];
        }
    }
    if (batch.length) yield batch;
}

async function loadPostgres() {
    const t0 = Date.now();
    P.stopPostgres();
    P.initPostgres();
    await P.startPostgres();
    const db = new Client({ connectionString: P.pgUrl() });
    await db.connect();
    // A table as a schemaless app keeps records: the fields the query filters and sorts on as columns,
    // the record itself as JSON.
    await db.query(`CREATE TABLE records (
        id    text COLLATE "C" PRIMARY KEY,
        tag   text     NOT NULL,
        num   bigint   NOT NULL,
        level smallint NOT NULL,
        doc   jsonb    NOT NULL)`);
    let n = 0;
    for await (const b of rowBatches(5000)) {
        await db.query(
            `INSERT INTO records (id, tag, num, level, doc)
             SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::smallint[], $5::jsonb[])`,
            [b.map((r) => r.id), b.map((r) => r.tag), b.map((r) => r.num), b.map((r) => r.level), b.map((r) => r.json)],
        );
        n += b.length;
    }
    for (const sql of PG_INDEXES) await db.query(sql);
    await db.query("VACUUM ANALYZE records");
    await db.query("CHECKPOINT");
    const size = (await db.query("SELECT pg_size_pretty(pg_total_relation_size('records')) AS s")).rows[0].s;
    await db.end();
    console.log(`  PostgreSQL loaded ${fmt(n)} records in ${secs(t0)} (${size})`);
    return (Date.now() - t0) / 1000;
}

const PG_INDEXES = [
    // Typical lane: every tag's records in number order, with the level inside the index, so records the
    // visitor may not read are skipped without visiting the table.
    "CREATE INDEX records_tag_num_level ON records (tag, num, level)",
    // Expert lane: one number-ordered run per tag and access level.
    "CREATE INDEX records_tag_level_num ON records (tag, level, num)",
];

const MONGO_INDEXES = [
    { tag: 1, num: 1, level: 1 },
    { tag: 1, level: 1, num: 1 },
];

async function loadMongo() {
    const t0 = Date.now();
    await P.stopMongo();
    fs.rmSync(P.DIR.mongo, { recursive: true, force: true });
    await P.startMongo();
    const client = new MongoClient(P.mongoUrl());
    await client.connect();
    const col = client.db("bench").collection("records");
    let n = 0;
    for await (const b of rowBatches(5000)) {
        await col.insertMany(
            b.map((r) => ({ _id: r.id, tag: r.tag, num: r.num, level: r.level, doc: JSON.parse(r.json) })),
            { ordered: false },
        );
        n += b.length;
    }
    for (const key of MONGO_INDEXES) await col.createIndex(key);
    await client.db("admin").command({ fsync: 1 });
    const st = await client.db("bench").command({ collStats: "records" });
    await client.close();
    console.log(
        `  MongoDB    loaded ${fmt(n)} records in ${secs(t0)} (${Math.round((st.storageSize + st.totalIndexSize) / 1e6)} MB)`,
    );
    return (Date.now() - t0) / 1000;
}

async function main() {
    for (const [name, bin] of Object.entries({ ddbd: C.BIN.ddbd, postgres: C.BIN.pg, mongod: C.BIN.mongod })) {
        if (!bin) throw new Error(`${name} was not found. See "1. Install" in README.md.`);
    }
    console.log(`Loading ${fmt(N)} records into DDBD, PostgreSQL and MongoDB (files in ${C.DATA})`);
    await P.stopAll();
    for (const [name, port] of Object.entries({ DDBD: C.PORTS.ddbd, PostgreSQL: C.PORTS.pg, MongoDB: C.PORTS.mongo })) {
        if (await P.portOpen(port))
            throw new Error(`Port ${port}, meant for ${name}, is used by another program. Stop it, or set ${name === "DDBD" ? "DDBD" : name === "PostgreSQL" ? "PG" : "MONGO"}_PORT.`);
    }
    fs.mkdirSync(C.DATA, { recursive: true });

    const load = {};
    load.ddbd = await loadDdbd();
    load.pg = await loadPostgres();
    load.mongo = await loadMongo();

    // Let DDBD settle: a fresh load leaves RocksDB sorting the new data into place in the background,
    // which would slow the first queries down. Restart it, wait until it is idle, then compact it: DDBD's
    // counterpart of the VACUUM ANALYZE and CHECKPOINT PostgreSQL got after its load (DDBD 0.4.5 or newer).
    console.log("  Letting DDBD finish sorting the fresh data into place...");
    await P.stopDdbd();
    await P.startDdbd();
    await P.waitDdbdIdle();
    try {
        process.stdout.write("  " + P.ddbdAdmin(["compact"]).trim().split("\n").pop() + "\n");
    } catch (e) {
        console.log("  (This DDBD has no compact command, so its files stay as loaded: use DDBD 0.4.5 or newer.)");
    }

    // Counts per tag and level, for the screen.
    const counts = {};
    for await (const b of rowBatches(20000)) {
        for (const r of b) {
            counts[r.tag] = counts[r.tag] || {};
            counts[r.tag][r.level] = (counts[r.tag][r.level] || 0) + 1;
        }
    }
    fs.writeFileSync(
        path.join(C.DATA, "dataset.json"),
        JSON.stringify({ records: N, made: new Date().toISOString(), load_seconds: load, counts, pg_indexes: PG_INDEXES, mongo_indexes: MONGO_INDEXES }, null, 1),
    );
    await P.stopAll();
    fs.rmSync(ROWS, { force: true });
    console.log(`Done. Start the benchmark screen with: npm start`);
}

if (require.main === module) {
    main().catch(async (e) => {
        console.error("\nSetup failed: " + e.message);
        process.exitCode = 1;
    });
}

module.exports = { PG_INDEXES, MONGO_INDEXES };
