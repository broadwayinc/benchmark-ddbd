"use strict";

const $ = (s, el = document) => el.querySelector(s);
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const LANES = ["ddbd", "typical", "expert"];
const DBN = { ddbd: "DDBD", pg: "PostgreSQL", mongo: "MongoDB" };
const css = getComputedStyle(document.documentElement);
const COLOR = {
    ddbd: css.getPropertyValue("--lane-ddbd").trim(),
    typical: css.getPropertyValue("--lane-typical").trim(),
    expert: css.getPropertyValue("--lane-expert").trim(),
};
const INK = css.getPropertyValue("--ink").trim();
const MUTED = css.getPropertyValue("--muted").trim();
const DIM = css.getPropertyValue("--dim").trim();
const LINE = css.getPropertyValue("--line").trim();
const CARD = css.getPropertyValue("--card").trim();
const TERM_LINES = 400;

let info = null;
let describes = null;
let run = null;
const ui = {};

// The screen's defaults: 500 records per query, 1,000 queries per lane, public records, Serverless with DDBD called
// directly, PostgreSQL in the typical (orange) lane and MongoDB in the expert lane.
const DEFAULTS = { tag: "A", cond: "gt", level: 0, count: 1000, limit: 500, typical: "pg", expert: "mongo", mode: "serverless", ddbdVia: "direct", ddbd: "socket" };
// v5: the defaults changed, so a browser that used the screen before starts again from them
const STORE = "ddbd-bench-params-v5";

// ?embed: shown inside the DDBD deck (ddbd.html). The deck starts the races (messages "run" and "stop") and hears
// how they go ("ready", "status"); the page starts from the defaults and keeps no settings of its own.
const EMBED = new URLSearchParams(location.search).has("embed");
const toDeck = (msg) => EMBED && window.parent !== window && window.parent.postMessage({ ddbdBench: msg.type, ...msg }, "*");

const params = (() => {
    // ddbdVia: how the page reaches DDBD in Serverless mode; ddbd: how the server reaches it in Server mode
    const d = { ...DEFAULTS };
    if (EMBED) return d;
    try {
        return Object.assign(d, JSON.parse(localStorage.getItem(STORE) || "{}"));
    } catch {
        return d;
    }
})();
function saveParams() {
    if (EMBED) return;
    try {
        localStorage.setItem(STORE, JSON.stringify(params));
    } catch {
        /* private window */
    }
}

const laneName = (key) => (key === "ddbd" ? "DDBD" : DBN[params[key]]);
const laneFull = (key) => {
    if (key !== "ddbd") return `${DBN[params[key]]} ${key}`;
    if (serverless()) return params.ddbdVia === "app" ? "DDBD via app server" : "DDBD";
    return params.ddbd === "http" ? "DDBD over HTTP" : "DDBD over socket";
};
const laneKind = {
    ddbd: "JSON query. Access rule built into the database, no index set-up.",
    typical: "Typical query: what an app developer writes, best indexes.",
    expert: "Expert query: hand-tuned, one sub-query per access level.",
};
const serverless = () => params.mode === "serverless";
const ddbdViaApp = () => serverless() && params.ddbdVia === "app";

// serverless mode: who carries the query from the page to the database
function lanePath(key) {
    const hop = (t) => `<span class="hop">${t}</span>`;
    const arrow = `<span class="arrow">&rarr;</span>`;
    if (key === "ddbd" && !ddbdViaApp()) return [hop("Browser"), arrow, `<span class="via">DDBD</span>`].join("");
    if (key === "ddbd") return [hop("Browser"), arrow, `<span class="via">App server</span>`, arrow, hop("DDBD (socket)")].join("");
    return [hop("Browser"), arrow, `<span class="via">App server</span>`, arrow, hop(esc(DBN[params[key]]))].join("");
}

// the request the page itself sends to DDBD in serverless mode
function ddbdFetchText(d) {
    const body = d.text.split("\n").slice(1).map((l, i) => (i ? "  " + l : l)).join("\n");
    const pub = params.level === 0;
    return [
        `// sent by this page straight to DDBD,`,
        pub ? `// public records: no sign-in, no token` : `// signed in as the visitor`,
        `fetch("http://127.0.0.1:${info.ddbd_port}/v1/getRecords", {`,
        `  method: "POST",`,
        ...(pub ? [] : [`  headers: { Authorization: "Bearer " + token },`]),
        `  body: JSON.stringify(${body})`,
        `})`,
    ].join("\n");
}

// ---------- segmented controls ----------

function seg(el, items, get, set) {
    if (items) {
        el.innerHTML = "";
        for (const { v, label, title } of items) {
            const b = document.createElement("button");
            b.type = "button";
            b.dataset.v = v;
            b.textContent = label;
            if (title) b.title = title;
            el.appendChild(b);
        }
    }
    for (const b of el.querySelectorAll("button")) {
        b.setAttribute("role", "radio");
        b.onclick = () => {
            if (run && run.active) return;
            set(b.dataset.v);
            mark();
            onParams();
        };
    }
    const mark = () => {
        for (const b of el.querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.v === String(get())));
    };
    mark();
    return mark;
}

function shareOf(level) {
    return info.levels.filter((l) => l.level <= level).reduce((a, l) => a + l.share, 0);
}
const pct = (s) => (s * 100).toFixed(1).replace(/\.0$/, "") + "%";
// level 0 is public: anyone reads it, with no sign-in; above it, a visitor signed in at that level
const levelName = (l) => (Number(l) === 0 ? "Public" : `Access ${Number(l)}`);

function scopeText() {
    const c = info.counts[params.tag] || {};
    const total = Object.values(c).reduce((a, b) => a + b, 0);
    let readable = 0;
    for (const [lvl, n] of Object.entries(c)) if (Number(lvl) <= params.level) readable += n;
    const lv = String(params.level).padStart(2, "0");
    $("#readable").textContent = params.level === 0 ? "that are public" : "that the visitor may read";
    $("#scope").innerHTML =
        params.level === 0
            ? `<b>Public:</b> the <b>${fmt(readable)}</b> records tagged <b>${params.tag}</b> at access level 00, read with no sign-in. ` +
              `No database checks a session or a record here, DDBD included.`
            : `<b>Access ${params.level}:</b> a visitor signed in at level ${lv} may read <b>${fmt(readable)}</b> of the ${fmt(total)} records tagged ` +
              `<b>${params.tag}</b>. DDBD checks the session and each record on every request; PostgreSQL and MongoDB check neither.`;
}

// ---------- query code ----------

function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function highlight(text, lang) {
    const re =
        /(--[^\n]*|\/\/[^\n]*)|("(?:[^"\\]|\\.)*"|'[^']*')(\s*:)?|\b(SELECT|FROM|WHERE|AND|ORDER|BY|LIMIT|UNION|ALL|AS|DESC|POST)\b|(\$[a-zA-Z]+)|\b(X)\b|\b(\d+)\b/g;
    let out = "";
    let last = 0;
    for (const m of text.matchAll(re)) {
        out += esc(text.slice(last, m.index));
        last = m.index + m[0].length;
        if (m[1]) out += `<span class="cm">${esc(m[1])}</span>`;
        else if (m[2]) out += m[3] && lang === "json" ? `<span class="k">${esc(m[2])}</span>${m[3]}` : `<span class="s">${esc(m[2])}</span>${m[3] || ""}`;
        else if (m[4] || m[5]) out += `<span class="k">${esc(m[0])}</span>`;
        else if (m[6]) out += `<span class="x">X</span>`;
        else out += `<span class="n">${m[0]}</span>`;
    }
    return out + esc(text.slice(last));
}

function laneDescribe(key) {
    if (!describes) return null;
    if (key !== "ddbd") return describes[`${params[key]}_${key}`];
    // the page itself over HTTP, or a server over DDBD's socket (the app server, or the benchmark server)
    if (serverless()) return ddbdViaApp() ? describes.ddbd_socket : describes.ddbd;
    return params.ddbd === "http" ? describes.ddbd : describes.ddbd_socket;
}

// The DDBD lane's picker: how DDBD is reached, which depends on the mode.
function renderDdbdPick() {
    const P = ui.ddbd.pick;
    const items = serverless()
        ? [{ v: "direct", label: "Direct", title: "The page calls DDBD itself, over HTTP" }, { v: "app", label: "App server", title: "The page calls the app server, which calls DDBD over its socket" }]
        : [{ v: "socket", label: "Socket", title: "The benchmark server calls DDBD over its socket, without HTTP" }, { v: "http", label: "HTTP", title: "The benchmark server calls DDBD over HTTP" }];
    const key = serverless() ? "ddbdVia" : "ddbd";
    if (P.built === key) return P.mark();
    P.built = key;
    P.mark = seg(P.el, items, () => params[key], (v) => (params[key] = v));
}

function renderCode() {
    for (const key of LANES) {
        const d = laneDescribe(key);
        const L = ui[key];
        L.name.textContent = laneName(key);
        L.kind.textContent =
            params.level === 0
                ? { ddbd: "JSON query naming level 00: no sign-in, no checks.", typical: "Typical query: one plain query on level 0, best indexes.", expert: "Expert query: at Public the same plain query, nothing to merge." }[key]
                : laneKind[key];
        L.termTitle.textContent = `${laneName(key).toLowerCase()} -- fetched records`;
        L.path.innerHTML = lanePath(key);
        if (key === "ddbd") renderDdbdPick();
        if (!d) continue;
        const pageFetch = key === "ddbd" && serverless() && !ddbdViaApp();
        const text = pageFetch ? ddbdFetchText(d) : d.text;
        L.code.innerHTML = highlight(text, pageFetch ? "js" : d.lang);
        L.lines.textContent = `${d.text.split("\n").length} lines, ${d.text.replace(/\s+/g, " ").length} characters`;
        L.note.textContent =
            serverless() && key !== "ddbd"
                ? `A browser cannot reach ${DBN[params[key]]}: the page calls an app server, which checks the session, adds the access rule and sends this query.`
                : key === "ddbd" && ddbdViaApp()
                  ? params.level === 0
                      ? "The page calls the app server, which sends this line on DDBD's socket, on a connection that never signed in: public records need none."
                      : "The page calls the app server, which sends this line on DDBD's socket, on the visitor's connection: no HTTP between them. DDBD checks the session and each record's access itself."
                  : serverless()
                    ? params.level === 0
                        ? "No server in between: public records need no sign-in, so the page just asks. No session or record check, like the others."
                        : "No server in between: the page signs in as the visitor, and DDBD checks the session and each record's access itself."
                    : d.note;
        L.pick.mark && L.pick.mark();
    }
    document.body.classList.toggle("serverless", serverless());
    renderLegend();
}

let describeSeq = 0;
async function onParams() {
    saveParams();
    scopeText();
    const seq = ++describeSeq;
    const q = new URLSearchParams({ tag: params.tag, cond: params.cond, level: params.level, limit: params.limit });
    const d = await (await fetch("/api/describe?" + q)).json();
    if (seq !== describeSeq) return;
    describes = d;
    renderCode();
}

// ---------- lanes ----------

function buildLanes() {
    const tpl = $("#laneTpl");
    for (const key of LANES) {
        const el = tpl.content.firstElementChild.cloneNode(true);
        el.dataset.lane = key;
        $("#lanes").appendChild(el);
        const L = (ui[key] = {
            el,
            name: $(".lane-name", el),
            kind: $(".lane-kind", el),
            elapsed: $(".elapsed", el),
            median: $(".median", el),
            done: $(".done", el),
            rows: $(".rows", el),
            bar: $(".bar i", el),
            code: $(".code code", el),
            lines: $(".code-lines", el),
            note: $(".code-note", el),
            term: $(".term-body", el),
            termTitle: $(".term-title", el),
            path: $(".lane-path", el),
            verdict: $(".verdict", el),
            pick: { el: $(".db-pick", el) },
        });
        if (key !== "ddbd") {
            L.pick.mark = seg(L.pick.el, null, () => params[key], (v) => (params[key] = v));
        }
    }
}

function freshLane() {
    return { points: [[0, 0]], done: 0, rows: 0, times: [], lines: [], dirty: true, stats: null };
}

function resetLanes() {
    for (const key of LANES) {
        const L = ui[key];
        L.el.classList.remove("live", "first");
        L.verdict.hidden = true;
        L.term.innerHTML = "";
        L.elapsed.textContent = "0.00";
        L.median.textContent = "-";
        L.done.textContent = "0";
        L.rows.textContent = "0";
        L.bar.style.width = "0";
    }
}

function setRunning(active) {
    const b = $("#start");
    b.classList.toggle("running", active);
    $("#startText").textContent = active ? "Stop" : "Start";
    for (const btn of document.querySelectorAll(".seg button")) btn.disabled = active;
}

function status(text, live) {
    const s = $("#status");
    s.textContent = text;
    s.classList.toggle("live", !!live);
    toDeck({ type: "status", text, live: !!live });
}

// ---------- the race ----------

function start() {
    if (run && run.active) return stop();
    resetLanes();
    run = {
        active: true,
        phase: "warming",
        t0: 0,
        count: params.count,
        params: { ...params },
        lanes: Object.fromEntries(LANES.map((k) => [k, freshLane()])),
        finished: [],
        result: null,
    };
    for (const key of LANES) {
        const r = run.lanes[key];
        r.lines.push(`<span class="t">$ connecting to ${esc(laneName(key))}, ${fmt(params.count)} queries with random X</span>`);
    }
    setRunning(true);
    status("Warming up", true);
    $("#check").innerHTML = "";
    $("#chartEmpty").hidden = true;
    renderSummary();
    if (serverless()) return void runServerless(run);
    const q = new URLSearchParams({
        tag: params.tag,
        cond: params.cond,
        level: params.level,
        count: params.count,
        typical: params.typical,
        expert: params.expert,
        ddbd: params.ddbd,
        limit: params.limit,
    });
    const es = new EventSource("/api/run?" + q);
    run.es = es;
    const me = run;
    es.addEventListener("start", (e) => {
        describes = JSON.parse(e.data).describe;
        renderCode();
    });
    es.addEventListener("phase", (e) => {
        const d = JSON.parse(e.data);
        me.phase = d.phase;
        if (d.phase === "running") {
            me.t0 = performance.now();
            status("Running", true);
            for (const key of LANES) ui[key].el.classList.add("live");
        }
    });
    es.addEventListener("batch", (e) => onBatch(me, JSON.parse(e.data)));
    es.addEventListener("lane-done", (e) => onLaneDone(me, JSON.parse(e.data)));
    es.addEventListener("done", (e) => onDone(me, JSON.parse(e.data)));
    es.addEventListener("failure", (e) => {
        es.close();
        finish(me, "Failed: " + JSON.parse(e.data).message);
    });
    es.onerror = () => {
        es.close();
        if (me.active) finish(me, "Connection lost");
    };
}

function stop() {
    if (!run || !run.active) return;
    run.cancelled = true;
    run.es && run.es.close();
    fetch("/api/stop", { method: "POST" }).catch(() => {});
    finish(run, "Stopped");
}

function finish(r, text) {
    r.active = false;
    r.phase = "finished";
    setRunning(false);
    status(text, false);
    for (const key of LANES) ui[key].el.classList.remove("live");
}

function onBatch(r, { lane, items }) {
    const L = r.lanes[lane];
    const op = r.params.cond === "lt" ? "<" : ">";
    for (const it of items) {
        L.done = it.i + 1;
        const count = it.n ?? it.rows.length; // records in the answer; only the first few are sent to the page
        L.rows += count;
        L.times.push(it.ms);
        L.points.push([it.t, L.done]);
        L.lines.push(
            `<span class="q">q ${String(it.i + 1).padStart(4, "0")}  num ${op} ${fmt(it.x)}</span>` +
                `<span class="t">  ${String(count).padStart(2)} rows  ${it.ms.toFixed(2)} ms</span>`,
        );
        // the rows themselves; when many arrive at once only the newest ones can be seen anyway
        const show = items.length > 6 ? it.rows.slice(0, 6) : it.rows;
        for (const [num, lvl, name] of show) {
            L.lines.push(`<span class="r">  ${fmt(num).padStart(13)}  ${r.params.tag}  L${lvl}  ${esc(name)}</span>`);
        }
        if (show.length < count) L.lines.push(`<span class="t">  ... ${fmt(count - show.length)} more</span>`);
    }
    if (L.lines.length > TERM_LINES) L.lines.splice(0, L.lines.length - TERM_LINES);
    L.dirty = true;
}

function onLaneDone(r, stats) {
    const L = r.lanes[stats.lane];
    L.stats = stats;
    if (r.phase !== "running" && r.phase !== "finished") return;
    r.finished.push(stats.lane);
    L.lines.push(`<span class="ok">done: ${fmt(stats.queries)} queries, ${fmt(stats.rows)} records in ${(stats.wall_ms / 1000).toFixed(2)} s</span>`);
    L.dirty = true;
    if (r.finished.length === 1) ui[stats.lane].el.classList.add("first");
    ui[stats.lane].el.classList.remove("live");
    renderVerdicts(r);
    renderSummary();
}

function onDone(r, d) {
    r.es.close();
    r.result = d;
    finish(r, "Finished");
    renderSummary();
    const checked = r.count * 2;
    const bad = Object.values(d.mismatches).reduce((a, b) => a + b, 0);
    $("#check").innerHTML =
        (bad === 0
            ? `<b>Same answers:</b> every one of the ${fmt(checked)} answers from ${esc(laneFull("typical"))} and ${esc(laneFull("expert"))} held exactly DDBD's records, in the same order.`
            : `<b>${fmt(bad)} of ${fmt(checked)} answers differed from DDBD's.</b>`) +
        ` The same ${fmt(r.count)} random X values went to every lane, the lanes taking turns one query at a time (each lane's time is the sum of its own query times)` +
        (r.params.mode !== "serverless"
            ? r.params.ddbd === "http"
                ? ". The benchmark server reached DDBD over HTTP."
                : ". The benchmark server reached DDBD over its socket, as it reaches the others through their own connections."
            : r.params.ddbdVia === "app"
              ? `, timed in this browser: every lane through the app server (DDBD over its socket).`
              : `, timed in this browser: DDBD called directly, ${esc([...new Set([DBN[r.params.typical], DBN[r.params.expert]])].join(" and "))} through the app server.`) +
        (r.params.level === 0
            ? ` <b>Public records:</b> no database checked a session or a record, DDBD included, so this is the like-for-like comparison.`
            : ` <b>On every request DDBD itself checked the visitor's session and each record's access;</b> ${esc([...new Set([DBN[r.params.typical], DBN[r.params.expert]])].join(" and "))} checked neither, the app adding the rule to the query.`);
}

function ratioText(key, r) {
    const me = r.lanes[key].stats;
    const dd = r.lanes.ddbd.stats;
    if (!me || !dd) return "";
    if (key === "ddbd") return "";
    const ratio = me.wall_ms / dd.wall_ms;
    if (ratio >= 1.05) return `<b>${ratio.toFixed(ratio < 10 ? 1 : 0)}x slower</b> than DDBD`;
    if (ratio <= 0.95) return `<b>${(1 / ratio).toFixed(1)}x faster</b> than DDBD`;
    return `<b>about as fast</b> as DDBD`;
}

function renderVerdicts(r) {
    for (const key of LANES) {
        const s = r.lanes[key].stats;
        const V = ui[key].verdict;
        if (!s) continue;
        const place = r.finished.indexOf(key) + 1;
        const rel = key === "ddbd" ? (place === 1 ? "Finished first" : `Finished ${place === 2 ? "second" : "third"}`) : ratioText(key, r) || "Finished";
        V.innerHTML = `<span class="v-time">${(s.wall_ms / 1000).toFixed(2)} s</span><span class="v-rel">${rel}. Median ${s.median_ms.toFixed(2)} ms per query.</span>`;
        V.hidden = false;
    }
}

// ---------- serverless mode: the race runs in this page ----------

function runServerless(r) {
    const p = r.params;
    // DDBD listens on 127.0.0.1 only; called by that address, so a "localhost" that resolves to IPv6 cannot miss it
    const ddbdUrl = `http://127.0.0.1:${info.ddbd_port}/v1`;
    const worker = new Worker("race-worker.js");
    r.es = { close: () => worker.terminate() };
    const fail = (text) => {
        worker.terminate();
        finish(r, "Failed");
        $("#check").innerHTML = `<b>Serverless mode could not run.</b> ${esc(text)}`;
    };
    worker.onmessage = (e) => {
        const m = e.data;
        if (!r.active && m.type !== "done") return;
        if (m.type === "phase") {
            r.phase = "running";
            r.t0 = performance.now();
            status("Running", true);
            for (const key of LANES) ui[key].el.classList.add("live");
        } else if (m.type === "batch") onBatch(r, m);
        else if (m.type === "lane-done") onLaneDone(r, m.stats);
        else if (m.type === "done") onDone(r, { params: p, lanes: m.lanes, mismatches: m.mismatches });
        else if (m.type === "failure") {
            fail(
                m.reach === "ddbd" && /fetch|NetworkError|Load failed/i.test(m.message)
                    ? `This page could not reach DDBD at ${ddbdUrl}. Serverless mode needs DDBD 0.4.2 or newer with this page's address in its cors_origins setting (npm start sets it for http://localhost:${location.port} and http://127.0.0.1:${location.port}).`
                    : m.message,
            );
        }
    };
    worker.onerror = (e) => fail(e.message || "The race worker stopped.");
    worker.postMessage({
        type: "start",
        ddbdUrl,
        appUrl: `${location.origin}/app/v1`,
        collection: info.collection,
        visitor: info.visitors.find((v) => v.level === p.level),
        params: p,
        xs: Array.from({ length: p.count }, () => 1 + Math.floor(Math.random() * 1e9)),
    });
}

// ---------- summary table ----------

function median(arr) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}

function renderSummary() {
    const tb = $("#summary tbody");
    const r = run;
    const rows = LANES.map((key) => {
        const L = r && r.lanes[key];
        const s = L && L.stats;
        const med = s ? s.median_ms : L ? median(L.times) : null;
        const p95 = s ? s.p95_ms : null;
        const all = s ? (s.wall_ms / 1000).toFixed(2) + " s" : "-";
        let rel = "";
        if (s && r.lanes.ddbd.stats) {
            if (key === "ddbd") {
                const others = LANES.filter((k) => k !== "ddbd").map((k) => r.lanes[k].stats).filter(Boolean);
                rel = others.length && others.every((o) => o.wall_ms > s.wall_ms) ? `<span class="win">fastest</span>` : "";
            } else {
                const ratio = s.wall_ms / r.lanes.ddbd.stats.wall_ms;
                rel = `<span class="rel">${ratio >= 1 ? ratio.toFixed(1) + "x slower" : (1 / ratio).toFixed(1) + "x faster"}</span>`;
            }
        }
        return `<tr><td><i style="background:${COLOR[key]}"></i>${esc(laneFull(key))}</td><td>${med == null ? "-" : med.toFixed(2) + " ms"}</td><td>${p95 == null ? "-" : p95.toFixed(2) + " ms"}</td><td>${all}</td><td>${rel}</td></tr>`;
    });
    tb.innerHTML = rows.join("");
}

function renderLegend() {
    $("#legend").innerHTML = LANES.map((k) => `<span><i style="background:${COLOR[k]}"></i>${esc(laneFull(k))}</span>`).join("");
}

// ---------- animation frame ----------

function elapsedOf(r, key) {
    const L = r.lanes[key];
    if (L.stats) return L.stats.wall_ms;
    if (r.phase !== "running") return 0;
    // the lanes take turns, so a lane's clock is its own query time so far, sent with each answer
    return L.points.length ? L.points[L.points.length - 1][0] : 0;
}

function frame() {
    if (run) {
        for (const key of LANES) {
            const L = run.lanes[key];
            const U = ui[key];
            U.elapsed.textContent = (elapsedOf(run, key) / 1000).toFixed(2);
            U.done.textContent = `${fmt(L.done)}/${fmt(run.count)}`;
            U.rows.textContent = fmt(L.rows);
            const m = L.stats ? L.stats.median_ms : median(L.times.slice(-300));
            U.median.textContent = m == null ? "-" : m.toFixed(2) + " ms";
            U.bar.style.width = (100 * L.done) / run.count + "%";
            if (L.dirty) {
                const n = Math.max(4, Math.floor(U.term.clientHeight / 18));
                U.term.innerHTML = L.lines.slice(-n).map((l) => `<div>${l}</div>`).join("");
                L.dirty = false;
            }
        }
        if (run.active && run.phase === "running") renderSummaryLive();
    }
    drawChart();
    requestAnimationFrame(frame);
}

let lastLive = 0;
function renderSummaryLive() {
    const now = performance.now();
    if (now - lastLive < 250) return;
    lastLive = now;
    renderSummary();
}

// ---------- chart ----------

const chart = { canvas: null, ctx: null, w: 0, h: 0, xMax: 1000, hoverX: null };

function sizeChart() {
    const wrap = $("#chartWrap");
    const dpr = window.devicePixelRatio || 1;
    chart.w = wrap.clientWidth;
    chart.h = wrap.clientHeight;
    chart.canvas.width = Math.max(1, chart.w * dpr);
    chart.canvas.height = Math.max(1, chart.h * dpr);
    chart.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function niceStep(range, target) {
    const raw = range / target;
    const p = 10 ** Math.floor(Math.log10(raw));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
    return 10 * p;
}

function countAt(points, t) {
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (points[mid][0] <= t) lo = mid;
        else hi = mid - 1;
    }
    return points[lo][1];
}

function drawChart() {
    const { ctx, w, h } = chart;
    if (!ctx || !w) return;
    ctx.clearRect(0, 0, w, h);
    if (!run) return;
    const pad = { l: 56, r: 150, t: 10, b: 24 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;
    if (pw < 40 || ph < 30) return;

    const heads = LANES.map((k) => elapsedOf(run, k));
    const target = Math.max(500, ...heads) * 1.08;
    chart.xMax += (target - chart.xMax) * 0.15;
    if (Math.abs(target - chart.xMax) < 1) chart.xMax = target;
    const xMax = chart.xMax;
    const yMax = run.count;
    const X = (t) => pad.l + (t / xMax) * pw;
    const Y = (n) => pad.t + ph - (n / yMax) * ph;

    // grid and axes: hairlines, recessive
    ctx.lineWidth = 1;
    ctx.strokeStyle = LINE;
    ctx.fillStyle = DIM;
    ctx.font = "11px JetBrains Mono, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const f of [0, 0.25, 0.5, 0.75, 1]) {
        const y = Math.round(Y(yMax * f)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(pad.l, y);
        ctx.lineTo(pad.l + pw, y);
        ctx.stroke();
        ctx.fillText(fmt(yMax * f), pad.l - 8, y);
    }
    const step = niceStep(xMax, Math.max(3, Math.floor(pw / 110)));
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let t = 0; t <= xMax; t += step) {
        const x = Math.round(X(t)) + 0.5;
        ctx.fillText(t >= 1000 || step >= 1000 ? (t / 1000).toFixed(step < 1000 ? 1 : 0) + " s" : t + " ms", x, pad.t + ph + 6);
    }

    // lines: 2px, round joins; each runs to its live head while the lane is still answering
    const labels = [];
    LANES.forEach((key, k) => {
        const L = run.lanes[key];
        const pts = L.points;
        ctx.strokeStyle = COLOR[key];
        ctx.lineWidth = 2;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.beginPath();
        let lastX = X(0);
        ctx.moveTo(X(0), Y(0));
        const stride = Math.max(1, Math.floor(pts.length / (pw * 1.5)));
        for (let i = 1; i < pts.length; i += stride) {
            ctx.lineTo(X(pts[i][0]), Y(pts[i][1]));
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(X(last[0]), Y(last[1]));
        const head = heads[k];
        if (!L.stats && run.phase === "running") ctx.lineTo(X(head), Y(last[1]));
        lastX = L.stats ? X(last[0]) : X(Math.max(head, last[0]));
        ctx.stroke();
        const hy = Y(L.done);
        // end marker with a surface ring
        ctx.beginPath();
        ctx.arc(lastX, hy, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = COLOR[key];
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = CARD;
        ctx.stroke();
        labels.push({ key, x: lastX, y: hy, text: laneFull(key) + (L.stats ? `  ${(L.stats.wall_ms / 1000).toFixed(2)} s` : "") });
    });

    // direct labels at the line ends, pushed apart so they never overlap
    labels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 16) labels[i].y = labels[i - 1].y + 16;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = "12px system-ui, sans-serif";
    for (const lb of labels) {
        const tx = Math.min(lb.x + 10, pad.l + pw + 10);
        ctx.fillStyle = COLOR[lb.key];
        ctx.fillRect(tx, lb.y - 1.5, 8, 3);
        ctx.fillStyle = INK;
        ctx.fillText(lb.text, tx + 13, lb.y);
    }

    // crosshair
    const tip = $("#tip");
    if (chart.hoverX != null && chart.hoverX >= pad.l && chart.hoverX <= pad.l + pw) {
        const t = ((chart.hoverX - pad.l) / pw) * xMax;
        ctx.strokeStyle = DIM;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(chart.hoverX) + 0.5, pad.t);
        ctx.lineTo(Math.round(chart.hoverX) + 0.5, pad.t + ph);
        ctx.stroke();
        const lines = LANES.map((key) => {
            const n = t <= elapsedOf(run, key) || run.lanes[key].stats ? countAt(run.lanes[key].points, t) : run.lanes[key].done;
            return `<span><i style="background:${COLOR[key]}"></i>${esc(laneFull(key))}<b>${fmt(n)}</b></span>`;
        });
        tip.innerHTML = `<div class="tt">at ${t >= 1000 ? (t / 1000).toFixed(2) + " s" : Math.round(t) + " ms"}, queries answered</div>` + lines.join("");
        tip.hidden = false;
        const left = chart.hoverX + 14 + 200 > w ? chart.hoverX - 14 - tip.offsetWidth : chart.hoverX + 14;
        tip.style.left = left + "px";
        tip.style.top = pad.t + 4 + "px";
    } else tip.hidden = true;
}

// ---------- about ----------

function renderAbout() {
    const lv = info.levels
        .map((l) => `<li>level ${String(l.level).padStart(2, "0")}${l.level === 0 ? " (public)" : ""}: ${pct(l.share)} of the records</li>`)
        .join("");
    $("#aboutBody").innerHTML = `
        <p>Every database holds the same ${fmt(info.records)} records: a unique random number from 1 to 1,000,000,000,
        one tag out of ${info.tags.length} (${info.tags[0]} to ${info.tags[info.tags.length - 1]}), and an access level set by the writer:</p>
        <ul>${lv}</ul>
        <p><b>Public</b> reads the records at level 00, which anyone may read: DDBD answers them with no sign-in, no session
        lookup and no record check, and PostgreSQL and MongoDB read them with one plain query on <code>level = 0</code>
        (the same in both of their lanes), so no database checks anything: the like-for-like comparison. <b>Access 1</b> to
        <b>Access 3</b> are a visitor signed in at that level, who may read every record at that level or below. Each lane asks for the number of records picked in the first line (${fmt(DEFAULTS.limit)} by default) with the
        chosen tag whose number is nearest above (or below) X, among the records the visitor may read, and receives the full
        record JSON, the same bytes from all three databases.</p>
        <h3>The race</h3>
        <ul>
            <li>Each lane gets the same list of random X values. The lanes take turns: each X goes to the three lanes one after another, the first lane changing every round, so no database competes with another for the machine.</li>
            <li>A lane's time is the sum of its own query times. The chart draws each lane against its own time, and the lanes finish in the order of their total.</li>
            <li>Before the clock starts, every lane answers 20 queries to warm up.</li>
            <li>Time per query runs from sending the request to holding the decoded records, measured in this server.</li>
            <li>Every answer from PostgreSQL and MongoDB is compared with DDBD's: the same records in the same order.</li>
        </ul>
        <h3>Modes and routes</h3>
        <p><b>Serverless</b>: this page runs the race itself and times every query in the browser, as a real app's users
        would wait for it. A browser cannot reach PostgreSQL or MongoDB, so their lanes go the way a real app must: the
        page calls an app server (part of this benchmark server), which checks the visitor's session, adds the access rule
        and sends the query. The DDBD lane's switch picks its route: <b>Direct</b>, the page signs in to DDBD and calls it
        itself, with nothing in between; or <b>App server</b>, the same route as the others, the app server calling DDBD
        over its socket (no HTTP) on a connection signed in as the visitor.</p>
        <p><b>Server</b>: the benchmark server sends every query itself and streams the answers to this page, which compares
        the databases alone. It reaches PostgreSQL and MongoDB through their own connections, and DDBD over its
        <b>Socket</b> (no HTTP, the default) or over <b>HTTP</b>.</p>
        <h3>What each database checks</h3>
        <ul>
            <li><b>DDBD</b> checks, on every request, who is asking (the session or agent key, and the caller's level) and
            whether each record may be read by them (its writer, level, private records and grants). Its times include both.</li>
            <li><b>PostgreSQL and MongoDB</b> check neither. The app connects once with one database account and adds the
            access rule (<code>level &lt;= L</code>) to every query; checking who the visitor is stays in the app (here the
            benchmark server, or the app server in Serverless mode).</li>
        </ul>
        <h3>Indexes</h3>
        <p>PostgreSQL ${esc(info.versions.pg)}:</p><pre>${esc(info.indexes.pg.join(";\n"))};</pre>
        <p>MongoDB ${esc(info.versions.mongo)}:</p><pre>${esc(info.indexes.mongo.join("\n"))}</pre>
        <p>DDBD ${esc(info.versions.ddbd)} needs no index set-up: the writer names the index and tag when saving a record.</p>
        <h3>What to expect</h3>
        <ul>
            <li>Serverless, DDBD Direct: the page calls DDBD itself while PostgreSQL and MongoDB need the app server in between, so DDBD usually finishes first.</li>
            <li>Through the same route (every lane via the app server, or Server mode with DDBD over its socket): DDBD and PostgreSQL are close, and PostgreSQL is usually a little faster, most when the visitor may read everything. MongoDB is slower than both.</li>
            <li>DDBD's query is the same short JSON for every visitor and needs no index set-up. The expert SQL needs one sub-query per access level the visitor may read, and must list every level in use.</li>
        </ul>
        <p>Machine: ${esc(info.machine.cpu || "")}, ${info.machine.cpus} CPUs, ${info.machine.memory_gb} GB memory. For more cases at once (six queries, every access level, both directions), run <code>npm run bench</code>.</p>`;
}

// ---------- start-up ----------

async function init() {
    info = await (await fetch("/api/info")).json();
    $("#dataset").textContent = `${fmt(info.records)} records in each database, the same data in all three. DDBD ${info.versions.ddbd} · PostgreSQL ${info.versions.pg} · MongoDB ${info.versions.mongo}`;
    if (!info.tags.includes(params.tag)) params.tag = info.tags[0];
    buildLanes();
    seg($("#tag"), info.tags.map((t) => ({ v: t, label: t })), () => params.tag, (v) => (params.tag = v));
    seg($("#cond"), null, () => params.cond, (v) => (params.cond = v));
    seg(
        $("#level"),
        info.levels.map((l) => ({
            v: String(l.level),
            label: levelName(l.level),
            title: l.level === 0 ? "public records (level 00): no sign-in" : `a visitor signed in at level ${String(l.level).padStart(2, "0")}: reads ${pct(shareOf(l.level))} of the records`,
        })),
        () => params.level,
        (v) => (params.level = Number(v)),
    );
    seg($("#count"), null, () => params.count, (v) => (params.count = Number(v)));
    if (!info.limits.includes(Number(params.limit))) params.limit = DEFAULTS.limit;
    seg($("#limit"), info.limits.map((v) => ({ v: String(v), label: fmt(v) })), () => params.limit, (v) => (params.limit = Number(v)));
    seg($("#mode"), null, () => params.mode, (v) => (params.mode = v));
    renderAbout();
    chart.canvas = $("#chart");
    chart.ctx = chart.canvas.getContext("2d");
    sizeChart();
    new ResizeObserver(sizeChart).observe($("#chartWrap"));
    chart.canvas.addEventListener("pointermove", (e) => (chart.hoverX = e.offsetX));
    chart.canvas.addEventListener("pointerleave", () => (chart.hoverX = null));
    $("#start").onclick = start;
    $("#fairness").onclick = () => $("#about").showModal();
    // DDBD's Web Admin, on DDBD's own port
    $("#adminLink").href = `http://127.0.0.1:${info.ddbd_port}/`;
    document.addEventListener("keydown", (e) => {
        // inside the deck, its keys (next/previous slide, pause, full screen) go to the deck
        if (EMBED && (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", "f", "F"].includes(e.key) || (e.key === " " && !e.target.closest("button, input, dialog")))) {
            e.preventDefault();
            toDeck({ type: "key", key: e.key });
            return;
        }
        if (e.target.closest && e.target.closest("button, input, dialog")) return;
        if (e.code === "Space" || e.code === "Enter") {
            e.preventDefault();
            start();
        } else if (e.key === "f") {
            if (document.fullscreenElement) document.exitFullscreen();
            else document.documentElement.requestFullscreen().catch(() => {});
        }
    });
    renderSummary();
    await onParams();
    requestAnimationFrame(frame);
    if (EMBED) {
        document.body.classList.add("embed");
        window.addEventListener("message", (e) => embedMessage(e));
        // the wheel moves the deck's slides, except over a list that scrolls or the dialog
        window.addEventListener(
            "wheel",
            (e) => {
                if (e.target.closest(".term-body, dialog")) return;
                e.preventDefault();
                toDeck({ type: "wheel", dx: e.deltaX, dy: e.deltaY });
            },
            { passive: false },
        );
        toDeck({ type: "ready" });
    }
}

// The deck's commands: run a race with the given databases in the two other lanes, or stop the race.
async function embedMessage(e) {
    const m = e.data;
    if (e.source !== window.parent || !m || typeof m.ddbdBench !== "string") return;
    if (run && run.active) stop();
    if (m.ddbdBench !== "run") return;
    for (const key of ["typical", "expert"]) if (m[key] === "pg" || m[key] === "mongo") params[key] = m[key];
    await onParams();
    start();
}

init().catch((e) => {
    $("#dataset").textContent = "Could not reach the benchmark server: " + e.message;
});
