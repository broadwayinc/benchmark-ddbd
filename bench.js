// npm run bench [-- <queries per cell>]
//
// The careful measurement behind the screen. The six lanes (DDBD over its socket and over HTTP, PostgreSQL typical
// and expert, MongoDB typical and expert) take turns: the same X goes to each in a rotating order, one query at a time, so no
// database competes with another for the machine and any drift of the machine reaches all of them alike.
// Every answer is checked against DDBD's (over its socket): the same records in the same order.
// Writes data/bench-results.json.
const fs = require("fs");
const path = require("path");
const C = require("./config");
const P = require("./lib/procs");
const E = require("./lib/engines");
const { warmAll } = require("./lib/warm");

const RUNS = Number(process.argv[2] || 300);
const WARM = 30;

function mulberry32(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const quantile = (s, q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];

async function main() {
    const started = await P.startAll(() => {});
    console.log(`Warming each database's cache before measuring (${C.CACHE_MB} MB each; not part of the results):`);
    await warmAll((l) => console.log("  " + l));
    const lanes = [
        { name: "DDBD socket", e: E.make("ddbd", "socket") },
        { name: "DDBD http", e: E.make("ddbd") },
        { name: "PostgreSQL typical", e: E.make("pg", "typical") },
        { name: "PostgreSQL expert", e: E.make("pg", "expert") },
        { name: "MongoDB typical", e: E.make("mongo", "typical") },
        { name: "MongoDB expert", e: E.make("mongo", "expert") },
    ];
    for (const l of lanes) await l.e.open();
    const rnd = mulberry32(7);
    const out = { records: JSON.parse(fs.readFileSync(path.join(C.DATA, "dataset.json"))).records, runs: RUNS, cells: [] };
    console.log(`${out.records.toLocaleString("en-US")} records, ${RUNS} queries per cell, median (p95) in ms\n`);
    let share = 0;
    for (const cond of ["gt", "lt"]) {
        share = 0;
        for (const { level, share: s } of C.LEVELS) {
            share += s;
            const xs = Array.from({ length: WARM + RUNS }, () => 1 + Math.floor(rnd() * 1_000_000_000));
            const times = lanes.map(() => []);
            let rows = 0;
            const bad = lanes.map(() => 0);
            for (let i = 0; i < xs.length; i++) {
                const q = { tag: "A", cond, x: xs[i], level };
                const ids = [];
                for (let k = 0; k < lanes.length; k++) {
                    const j = (i + k) % lanes.length;
                    const t0 = performance.now();
                    const docs = await lanes[j].e.query(q);
                    const ms = performance.now() - t0;
                    if (i >= WARM) times[j].push(ms);
                    ids[j] = docs.map((d) => d.record_id).join(",");
                    if (j === 0 && i >= WARM) rows += docs.length;
                }
                if (i >= WARM) ids.forEach((v, j) => (bad[j] += v !== ids[0]));
            }
            const cell = { cond, level, share, avg_rows: rows / RUNS, lanes: {} };
            const parts = [];
            lanes.forEach((l, j) => {
                const t = times[j].sort((a, b) => a - b);
                cell.lanes[l.name] = { median: quantile(t, 0.5), p95: quantile(t, 0.95), mismatches: bad[j] };
                parts.push(`${l.name} ${quantile(t, 0.5).toFixed(2)} (${quantile(t, 0.95).toFixed(1)})${bad[j] ? ` ${bad[j]} DIFFERENT` : ""}`);
            });
            out.cells.push(cell);
            console.log(`num ${cond === "lt" ? "<" : ">"} X, reads ${(share * 100).toFixed(1).replace(/\.0$/, "")}%, ${cell.avg_rows.toFixed(0)} rows | ${parts.join(" | ")}`);
        }
    }
    fs.writeFileSync(path.join(C.DATA, "bench-results.json"), JSON.stringify(out, null, 1));
    for (const l of lanes) await l.e.close();
    await P.stopAll(started);
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
