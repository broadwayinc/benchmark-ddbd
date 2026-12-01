// Serverless mode: the race, run in a worker thread of this page so the timing is not held up by the page
// drawing its terminals and chart. The worker signs in to DDBD and to the app server as the visitor, then
// the lanes take turns: each X goes to the three lanes one after another (the first lane changing every
// round), and each lane's clock is the sum of its own query times. It posts what it got.
"use strict";

let cancelled = false;

async function postJson(url, body, token) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    const out = await res.json();
    if (out && out.error) throw new Error(`${url}: ${out.error.message || out.error.code}`);
    return out;
}

self.onmessage = async (e) => {
    if (e.data.type === "cancel") {
        cancelled = true;
        return;
    }
    const { ddbdUrl, appUrl, collection, visitor, params: p, xs } = e.data;
    const limit = p.limit;
    const op = p.cond === "lt" ? "<" : ">";
    let ddTok, appTok;
    const viaApp = p.ddbdVia === "app";
    const isPublic = p.level === 0; // public records: no sign-in at DDBD
    if (!viaApp && !isPublic) {
        try {
            ddTok = (await postJson(`${ddbdUrl}/login`, { username: visitor.username, password: visitor.password })).token;
        } catch (err) {
            self.postMessage({ type: "failure", reach: "ddbd", message: err.message });
            return;
        }
    }
    try {
        appTok = (await postJson(`${appUrl}/login`, { username: visitor.username, password: visitor.password })).token;
    } catch (err) {
        self.postMessage({ type: "failure", reach: "app", message: err.message });
        return;
    }
    const query = {
        ddbd: (x) =>
            viaApp
                ? postJson(`${appUrl}/records`, { lane: "ddbd", db: "ddbd", tag: p.tag, cond: p.cond, x, limit }, appTok).then((o) => o.list)
                : postJson(
                      `${ddbdUrl}/getRecords`,
                      {
                          query: { collection: isPublic ? { name: collection, access_level: "00" } : collection, tag: p.tag, index: { name: "num", condition: op, value: x } },
                          fetch: p.cond === "lt" ? { limit, ascending: false } : { limit },
                      },
                      ddTok,
                  ).then((o) => o.list),
        typical: (x) => postJson(`${appUrl}/records`, { lane: "typical", db: p.typical, tag: p.tag, cond: p.cond, x, limit }, appTok).then((o) => o.list),
        expert: (x) => postJson(`${appUrl}/records`, { lane: "expert", db: p.expert, tag: p.tag, cond: p.cond, x, limit }, appTok).then((o) => o.list),
    };
    const lanes = ["ddbd", "typical", "expert"];
    try {
        // warm-up, not timed
        for (let i = 0; i < 20 && !cancelled; i++) for (const key of lanes) await query[key](1 + Math.floor(Math.random() * 1e9));
    } catch (err) {
        self.postMessage({ type: "failure", message: err.message });
        return;
    }
    if (cancelled) return;
    self.postMessage({ type: "phase", phase: "running" });
    const buffers = Object.fromEntries(lanes.map((k) => [k, []]));
    const flush = () => {
        for (const k of lanes) if (buffers[k].length) self.postMessage({ type: "batch", lane: k, items: buffers[k].splice(0) });
    };
    const timer = setInterval(flush, 40);
    const ids = Object.fromEntries(lanes.map((k) => [k, []]));
    const times = Object.fromEntries(lanes.map((k) => [k, []]));
    const rows = Object.fromEntries(lanes.map((k) => [k, 0]));
    const own = Object.fromEntries(lanes.map((k) => [k, 0]));
    let failed = null;
    for (let i = 0; i < xs.length && !cancelled && !failed; i++) {
        for (let r = 0; r < lanes.length && !failed; r++) {
            const key = lanes[(i + r) % lanes.length];
            const s = performance.now();
            let list;
            try {
                list = await query[key](xs[i]);
            } catch (err) {
                failed = err.message;
                break;
            }
            const ms = performance.now() - s;
            times[key].push(ms);
            rows[key] += list.length;
            own[key] += ms;
            ids[key][i] = list.map((d) => d.record_id).join(",");
            buffers[key].push({ i, x: xs[i], ms, t: own[key], n: list.length, rows: list.slice(0, 20).map((d) => [d.data.num, d.collection.access_level, d.data.name, d.record_id]) });
        }
    }
    clearInterval(timer);
    flush();
    if (cancelled) return;
    if (failed) {
        self.postMessage({ type: "failure", message: failed });
        return;
    }
    const results = lanes.map((key) => {
        const sorted = [...times[key]].sort((a, b) => a - b);
        const q = (f) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))] : 0);
        return { lane: key, queries: times[key].length, rows: rows[key], wall_ms: own[key], median_ms: q(0.5), p95_ms: q(0.95) };
    });
    // finished in the order of their own total time
    for (const st of [...results].sort((a, b) => a.wall_ms - b.wall_ms)) self.postMessage({ type: "lane-done", stats: st });
    const mismatches = {};
    for (const key of ["typical", "expert"]) {
        let bad = 0;
        for (let i = 0; i < xs.length; i++) bad += ids[key][i] !== ids.ddbd[i];
        mismatches[key] = bad;
    }
    self.postMessage({ type: "done", lanes: results, mismatches });
};
