"use strict";

const $ = (s, el = document) => el.querySelector(s);

// Language: English, or Korean when the address ends in #KR (any case). Changing the hash reloads the page in
// the other language. Static text carries its Korean in data-ko (text, may hold markup), data-ko-title and
// data-ko-aria-label; text written here goes through tr(english, korean).
const isKoHash = () => /^#kr$/i.test(location.hash);
const KO = isKoHash();
const tr = (en, ko) => (KO ? ko : en);
window.addEventListener("hashchange", () => isKoHash() !== KO && location.reload());
function localizeStatic(root) {
    if (!KO) return;
    for (const el of root.querySelectorAll("[data-ko]")) el.innerHTML = el.dataset.ko;
    for (const el of root.querySelectorAll("[data-ko-title]")) el.title = el.dataset.koTitle;
    for (const el of root.querySelectorAll("[data-ko-aria-label]")) el.setAttribute("aria-label", el.dataset.koAriaLabel);
}
document.documentElement.lang = KO ? "ko" : "en";
localizeStatic(document);
localizeStatic($("#laneTpl").content);
// Korean particles: the form after a word that ends in a consonant, or the one after a vowel. Hangul is read from
// its last syllable; of the Latin names here only PostgreSQL ends in a consonant.
function josa(word, withFinal, withoutFinal) {
    const c = word.charCodeAt(word.length - 1);
    const final = c >= 0xac00 && c <= 0xd7a3 ? (c - 0xac00) % 28 !== 0 : /PostgreSQL$/.test(word);
    return word + (final ? withFinal : withoutFinal);
}
const andList = (names) => (KO ? names.map((n, i) => (i < names.length - 1 ? josa(n, "과", "와") : n)).join(" ") : names.join(" and "));
// the notes the server writes under each query, in Korean
function koNote(note) {
    if (!KO || !note) return note;
    const fixed = {
        "Public records: no sign-in, no token. DDBD checks no session and no record, like the others.":
            "공개 레코드: 로그인도 토큰도 없습니다. 다른 데이터베이스처럼 DDBD도 세션과 레코드를 확인하지 않습니다.",
        "One line on DDBD's socket, on a connection that never signed in: public records need no session. DDBD checks no session and no record, like the others.":
            "로그인하지 않은 연결로 DDBD 소켓에 보내는 한 줄입니다. 공개 레코드는 세션이 필요 없습니다. 다른 데이터베이스처럼 DDBD도 세션과 레코드를 확인하지 않습니다.",
        "Public records: one plain query on level 0. No access rule to add.": "공개 레코드: level 0에 대한 단순한 쿼리 하나입니다. 추가할 접근 규칙이 없습니다.",
        "The app adds the access rule (level <= visitor's level) to every query.": "앱이 모든 쿼리에 접근 규칙(level <= 방문자의 레벨)을 추가합니다.",
        "One sub-query per access level the visitor may read, merged. The app must know every level in use.":
            "방문자가 읽을 수 있는 접근 레벨마다 하위 쿼리 하나를 실행해 합칩니다. 앱이 사용 중인 모든 레벨을 알아야 합니다.",
        "One pipeline branch per access level the visitor may read, merged. The app must know every level in use.":
            "방문자가 읽을 수 있는 접근 레벨마다 파이프라인 분기 하나를 실행해 합칩니다. 앱이 사용 중인 모든 레벨을 알아야 합니다.",
    };
    if (fixed[note]) return fixed[note];
    let m = note.match(/^Signed in as (\S+) \(level (\d+)\)\. DDBD checks the session and each record's access itself\.$/);
    if (m) return `${m[1]}(레벨 ${m[2]})로 로그인했습니다. 세션과 레코드별 접근 권한은 DDBD가 직접 확인합니다.`;
    m = note.match(/^One line on DDBD's socket, on a connection signed in once as (\S+)\. No HTTP; DDBD checks the session and each record's access itself\.$/);
    if (m) return `${m[1]} 계정으로 한 번 로그인한 연결로 DDBD 소켓에 보내는 한 줄입니다. HTTP 없이, 세션과 레코드별 접근 권한은 DDBD가 직접 확인합니다.`;
    return note;
}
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
    if (key !== "ddbd") return `${DBN[params[key]]} ${tr(key, { typical: "일반", expert: "전문가" }[key])}`;
    if (serverless()) return params.ddbdVia === "app" ? tr("DDBD via app server", "DDBD (앱 서버 경유)") : "DDBD";
    return params.ddbd === "http" ? tr("DDBD over HTTP", "DDBD (HTTP)") : tr("DDBD over socket", "DDBD (소켓)");
};
const laneKind = tr(
    {
        ddbd: "JSON query. Access rule built into the database, no index set-up.",
        typical: "Typical query: what an app developer writes, best indexes.",
        expert: "Expert query: hand-tuned, one sub-query per access level.",
    },
    {
        ddbd: "JSON 쿼리. 접근 규칙이 데이터베이스에 내장되어 있고 인덱스 설정이 필요 없습니다.",
        typical: "일반 쿼리: 앱 개발자가 작성하는 쿼리, 최적의 인덱스.",
        expert: "전문가 쿼리: 직접 튜닝, 접근 레벨마다 하위 쿼리 하나.",
    },
);
const serverless = () => params.mode === "serverless";
const ddbdViaApp = () => serverless() && params.ddbdVia === "app";

// serverless mode: who carries the query from the page to the database
function lanePath(key) {
    const hop = (t) => `<span class="hop">${t}</span>`;
    const arrow = `<span class="arrow">&rarr;</span>`;
    const browser = hop(tr("Browser", "브라우저"));
    const app = `<span class="via">${tr("App server", "앱 서버")}</span>`;
    if (key === "ddbd" && !ddbdViaApp()) return [browser, arrow, `<span class="via">DDBD</span>`].join("");
    if (key === "ddbd") return [browser, arrow, app, arrow, hop(tr("DDBD (socket)", "DDBD (소켓)"))].join("");
    return [browser, arrow, app, arrow, hop(esc(DBN[params[key]]))].join("");
}

// the request the page itself sends to DDBD in serverless mode
function ddbdFetchText(d) {
    const body = d.text.split("\n").slice(1).map((l, i) => (i ? "  " + l : l)).join("\n");
    const pub = params.level === 0;
    return [
        tr(`// sent by this page straight to DDBD,`, `// 이 페이지가 DDBD로 직접 보냄,`),
        pub ? tr(`// public records: no sign-in, no token`, `// 공개 레코드: 로그인 없음, 토큰 없음`) : tr(`// signed in as the visitor`, `// 방문자로 로그인`),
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
const levelName = (l) => (Number(l) === 0 ? tr("Public", "공개") : tr(`Access ${Number(l)}`, `레벨 ${Number(l)}`));

function scopeText() {
    const c = info.counts[params.tag] || {};
    const total = Object.values(c).reduce((a, b) => a + b, 0);
    let readable = 0;
    for (const [lvl, n] of Object.entries(c)) if (Number(lvl) <= params.level) readable += n;
    const lv = String(params.level).padStart(2, "0");
    $("#readable").textContent =
        params.level === 0 ? tr("that are public", "· 공개 레코드만") : tr("that the visitor may read", "· 방문자가 읽을 수 있는 레코드만");
    $("#scope").innerHTML = KO
        ? params.level === 0
            ? `<b>공개:</b> 접근 레벨 00이고 <b>${params.tag}</b> 태그가 붙은 레코드 <b>${fmt(readable)}</b>개를 로그인 없이 읽습니다. ` +
              `DDBD를 포함해 어떤 데이터베이스도 세션이나 레코드를 확인하지 않습니다.`
            : `<b>레벨 ${params.level}:</b> 레벨 ${lv}로 로그인한 방문자는 <b>${params.tag}</b> 태그가 붙은 레코드 ${fmt(total)}개 중 ` +
              `<b>${fmt(readable)}</b>개를 읽을 수 있습니다. DDBD는 요청마다 세션과 각 레코드를 확인하고, PostgreSQL과 MongoDB는 둘 다 확인하지 않습니다.`
        : params.level === 0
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
        ? [
              { v: "direct", label: tr("Direct", "직접"), title: tr("The page calls DDBD itself, over HTTP", "페이지가 HTTP로 DDBD를 직접 호출합니다") },
              { v: "app", label: tr("App server", "앱 서버"), title: tr("The page calls the app server, which calls DDBD over its socket", "페이지가 앱 서버를 호출하고, 앱 서버가 소켓으로 DDBD를 호출합니다") },
          ]
        : [
              { v: "socket", label: tr("Socket", "소켓"), title: tr("The benchmark server calls DDBD over its socket, without HTTP", "벤치마크 서버가 HTTP 없이 소켓으로 DDBD를 호출합니다") },
              { v: "http", label: "HTTP", title: tr("The benchmark server calls DDBD over HTTP", "벤치마크 서버가 HTTP로 DDBD를 호출합니다") },
          ];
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
                ? tr(
                      { ddbd: "JSON query naming level 00: no sign-in, no checks.", typical: "Typical query: one plain query on level 0, best indexes.", expert: "Expert query: at Public the same plain query, nothing to merge." },
                      { ddbd: "레벨 00을 지정한 JSON 쿼리: 로그인 없음, 확인 없음.", typical: "일반 쿼리: level 0에 대한 단순한 쿼리 하나, 최적의 인덱스.", expert: "전문가 쿼리: 공개에서는 같은 단순한 쿼리, 합칠 것이 없습니다." },
                  )[key]
                : laneKind[key];
        L.termTitle.textContent = `${laneName(key).toLowerCase()} -- ${tr("fetched records", "가져온 레코드")}`;
        L.path.innerHTML = lanePath(key);
        if (key === "ddbd") renderDdbdPick();
        if (!d) continue;
        const pageFetch = key === "ddbd" && serverless() && !ddbdViaApp();
        const text = pageFetch ? ddbdFetchText(d) : d.text;
        L.code.innerHTML = highlight(text, pageFetch ? "js" : d.lang);
        L.lines.textContent = tr(`${d.text.split("\n").length} lines, ${d.text.replace(/\s+/g, " ").length} characters`, `${d.text.split("\n").length}줄, ${d.text.replace(/\s+/g, " ").length}자`);
        L.note.textContent =
            serverless() && key !== "ddbd"
                ? tr(
                      `A browser cannot reach ${DBN[params[key]]}: the page calls an app server, which checks the session, adds the access rule and sends this query.`,
                      `브라우저는 ${DBN[params[key]]}에 직접 접속할 수 없습니다. 페이지가 앱 서버를 호출하면, 앱 서버가 세션을 확인하고 접근 규칙을 추가해 이 쿼리를 보냅니다.`,
                  )
                : key === "ddbd" && ddbdViaApp()
                  ? params.level === 0
                      ? tr(
                            "The page calls the app server, which sends this line on DDBD's socket, on a connection that never signed in: public records need none.",
                            "페이지가 앱 서버를 호출하고, 앱 서버가 로그인하지 않은 연결로 DDBD 소켓에 이 줄을 보냅니다. 공개 레코드는 로그인이 필요 없습니다.",
                        )
                      : tr(
                            "The page calls the app server, which sends this line on DDBD's socket, on the visitor's connection: no HTTP between them. DDBD checks the session and each record's access itself.",
                            "페이지가 앱 서버를 호출하고, 앱 서버가 방문자의 연결로 DDBD 소켓에 이 줄을 보냅니다. 둘 사이에 HTTP는 없습니다. 세션과 레코드별 접근 권한은 DDBD가 직접 확인합니다.",
                        )
                  : serverless()
                    ? params.level === 0
                        ? tr(
                              "No server in between: public records need no sign-in, so the page just asks. No session or record check, like the others.",
                              "중간에 서버가 없습니다. 공개 레코드는 로그인이 필요 없어 페이지가 바로 요청합니다. 다른 데이터베이스처럼 세션이나 레코드 확인도 없습니다.",
                          )
                        : tr(
                              "No server in between: the page signs in as the visitor, and DDBD checks the session and each record's access itself.",
                              "중간에 서버가 없습니다. 페이지가 방문자로 로그인하고, 세션과 레코드별 접근 권한은 DDBD가 직접 확인합니다.",
                          )
                    : koNote(d.note);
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
    $("#startText").textContent = active ? tr("Stop", "정지") : tr("Start", "시작");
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
    status(tr("Warming up", "워밍업 중"), true);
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
            status(tr("Running", "실행 중"), true);
            for (const key of LANES) ui[key].el.classList.add("live");
        }
    });
    es.addEventListener("batch", (e) => onBatch(me, JSON.parse(e.data)));
    es.addEventListener("lane-done", (e) => onLaneDone(me, JSON.parse(e.data)));
    es.addEventListener("done", (e) => onDone(me, JSON.parse(e.data)));
    es.addEventListener("failure", (e) => {
        es.close();
        finish(me, tr("Failed: ", "실패: ") + JSON.parse(e.data).message);
    });
    es.onerror = () => {
        es.close();
        if (me.active) finish(me, tr("Connection lost", "연결 끊김"));
    };
}

function stop() {
    if (!run || !run.active) return;
    run.cancelled = true;
    run.es && run.es.close();
    fetch("/api/stop", { method: "POST" }).catch(() => {});
    finish(run, tr("Stopped", "정지됨"));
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
    finish(r, tr("Finished", "완료"));
    renderSummary();
    const checked = r.count * 2;
    const bad = Object.values(d.mismatches).reduce((a, b) => a + b, 0);
    const others = [...new Set([DBN[r.params.typical], DBN[r.params.expert]])];
    if (KO) {
        const topic = josa(andList(others), "은", "는");
        $("#check").innerHTML =
            (bad === 0
                ? `<b>같은 답변:</b> ${esc(josa(laneFull("typical"), "과", "와"))} ${esc(laneFull("expert"))}의 답변 ${fmt(checked)}개 모두 DDBD와 정확히 같은 레코드를 같은 순서로 담았습니다.`
                : `<b>답변 ${fmt(checked)}개 중 ${fmt(bad)}개가 DDBD와 달랐습니다.</b>`) +
            ` 모든 레인에 같은 무작위 X 값 ${fmt(r.count)}개를 보냈고, 레인들이 쿼리 하나씩 번갈아 실행했습니다(각 레인의 시간은 자기 쿼리 시간의 합입니다).` +
            (r.params.mode !== "serverless"
                ? r.params.ddbd === "http"
                    ? " 벤치마크 서버는 HTTP로 DDBD에 접속했습니다."
                    : " 벤치마크 서버는 다른 데이터베이스에 각자의 연결로 접속하듯 DDBD에는 소켓으로 접속했습니다."
                : r.params.ddbdVia === "app"
                  ? " 이 브라우저에서 측정했으며, 모든 레인이 앱 서버를 거쳤습니다(DDBD는 소켓)."
                  : ` 이 브라우저에서 측정했으며, DDBD는 직접 호출하고 ${esc(topic)} 앱 서버를 거쳤습니다.`) +
            (r.params.level === 0
                ? ` <b>공개 레코드:</b> DDBD를 포함해 어떤 데이터베이스도 세션이나 레코드를 확인하지 않았으므로, 같은 조건에서의 비교입니다.`
                : ` <b>DDBD는 요청마다 방문자의 세션과 각 레코드의 접근 권한을 직접 확인했습니다.</b> ${esc(topic)} 둘 다 확인하지 않았고, 앱이 쿼리에 규칙을 추가했습니다.`);
        return;
    }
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
              : `, timed in this browser: DDBD called directly, ${esc(andList(others))} through the app server.`) +
        (r.params.level === 0
            ? ` <b>Public records:</b> no database checked a session or a record, DDBD included, so this is the like-for-like comparison.`
            : ` <b>On every request DDBD itself checked the visitor's session and each record's access;</b> ${esc(andList(others))} checked neither, the app adding the rule to the query.`);
}

function ratioText(key, r) {
    const me = r.lanes[key].stats;
    const dd = r.lanes.ddbd.stats;
    if (!me || !dd) return "";
    if (key === "ddbd") return "";
    const ratio = me.wall_ms / dd.wall_ms;
    if (ratio >= 1.05) return tr(`<b>${ratio.toFixed(ratio < 10 ? 1 : 0)}x slower</b> than DDBD`, `<b>DDBD보다 ${ratio.toFixed(ratio < 10 ? 1 : 0)}배 느림</b>`);
    if (ratio <= 0.95) return tr(`<b>${(1 / ratio).toFixed(1)}x faster</b> than DDBD`, `<b>DDBD보다 ${(1 / ratio).toFixed(1)}배 빠름</b>`);
    return tr(`<b>about as fast</b> as DDBD`, `<b>DDBD와 거의 같은 속도</b>`);
}

function renderVerdicts(r) {
    for (const key of LANES) {
        const s = r.lanes[key].stats;
        const V = ui[key].verdict;
        if (!s) continue;
        const place = r.finished.indexOf(key) + 1;
        const rel =
            key === "ddbd"
                ? tr(place === 1 ? "Finished first" : `Finished ${place === 2 ? "second" : "third"}`, `${place}위로 완료`)
                : ratioText(key, r) || tr("Finished", "완료");
        const med = s.median_ms.toFixed(2);
        V.innerHTML = `<span class="v-time">${(s.wall_ms / 1000).toFixed(2)} s</span><span class="v-rel">${rel}. ${tr(`Median ${med} ms per query.`, `쿼리당 중앙값 ${med} ms.`)}</span>`;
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
        finish(r, tr("Failed", "실패"));
        $("#check").innerHTML = `<b>${tr("Serverless mode could not run.", "서버리스 모드를 실행할 수 없습니다.")}</b> ${esc(text)}`;
    };
    worker.onmessage = (e) => {
        const m = e.data;
        if (!r.active && m.type !== "done") return;
        if (m.type === "phase") {
            r.phase = "running";
            r.t0 = performance.now();
            status(tr("Running", "실행 중"), true);
            for (const key of LANES) ui[key].el.classList.add("live");
        } else if (m.type === "batch") onBatch(r, m);
        else if (m.type === "lane-done") onLaneDone(r, m.stats);
        else if (m.type === "done") onDone(r, { params: p, lanes: m.lanes, mismatches: m.mismatches });
        else if (m.type === "failure") {
            fail(
                m.reach === "ddbd" && /fetch|NetworkError|Load failed/i.test(m.message)
                    ? tr(
                          `This page could not reach DDBD at ${ddbdUrl}. Serverless mode needs DDBD 0.4.2 or newer with this page's address in its cors_origins setting (npm start sets it for http://localhost:${location.port} and http://127.0.0.1:${location.port}).`,
                          `이 페이지가 ${ddbdUrl}의 DDBD에 접속할 수 없습니다. 서버리스 모드에는 DDBD 0.4.2 이상과 cors_origins 설정에 이 페이지 주소가 필요합니다(npm start가 http://localhost:${location.port}와 http://127.0.0.1:${location.port}로 설정합니다).`,
                      )
                    : m.message,
            );
        }
    };
    worker.onerror = (e) => fail(e.message || tr("The race worker stopped.", "레이스 워커가 멈췄습니다."));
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
                rel = others.length && others.every((o) => o.wall_ms > s.wall_ms) ? `<span class="win">${tr("fastest", "가장 빠름")}</span>` : "";
            } else {
                const ratio = s.wall_ms / r.lanes.ddbd.stats.wall_ms;
                rel = `<span class="rel">${ratio >= 1 ? ratio.toFixed(1) + tr("x slower", "배 느림") : (1 / ratio).toFixed(1) + tr("x faster", "배 빠름")}</span>`;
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
        const at = t >= 1000 ? (t / 1000).toFixed(2) + " s" : Math.round(t) + " ms";
        tip.innerHTML = `<div class="tt">${tr(`at ${at}, queries answered`, `${at} 시점, 응답한 쿼리 수`)}</div>` + lines.join("");
        tip.hidden = false;
        const left = chart.hoverX + 14 + 200 > w ? chart.hoverX - 14 - tip.offsetWidth : chart.hoverX + 14;
        tip.style.left = left + "px";
        tip.style.top = pad.t + 4 + "px";
    } else tip.hidden = true;
}

// ---------- about ----------

function renderAbout() {
    if (KO) return renderAboutKo();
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

function renderAboutKo() {
    const lv = info.levels
        .map((l) => `<li>레벨 ${String(l.level).padStart(2, "0")}${l.level === 0 ? "(공개)" : ""}: 전체 레코드의 ${pct(l.share)}</li>`)
        .join("");
    $("#aboutBody").innerHTML = `
        <p>모든 데이터베이스에 같은 레코드 ${fmt(info.records)}개가 들어 있습니다. 각 레코드는 1부터 1,000,000,000 사이의 고유한 무작위 숫자,
        태그 ${info.tags.length}개(${info.tags[0]}~${info.tags[info.tags.length - 1]}) 중 하나, 그리고 작성자가 정한 접근 레벨을 가집니다.</p>
        <ul>${lv}</ul>
        <p><b>공개</b>는 누구나 읽을 수 있는 레벨 00의 레코드를 읽습니다. DDBD는 로그인, 세션 조회, 레코드 확인 없이 응답하고,
        PostgreSQL과 MongoDB는 <code>level = 0</code> 조건의 단순한 쿼리 하나로 읽습니다(두 레인 모두 같음). 어떤 데이터베이스도 아무것도
        확인하지 않으므로 같은 조건에서의 비교입니다. <b>레벨 1</b>~<b>레벨 3</b>은 해당 레벨로 로그인해 그 레벨 이하의 모든 레코드를 읽을 수 있는
        방문자입니다. 각 레인은 첫 줄에서 고른 수(기본 ${fmt(DEFAULTS.limit)}개)만큼, 방문자가 읽을 수 있는 레코드 중 선택한 태그가 붙고 숫자가
        X보다 크면서(또는 작으면서) 가장 가까운 레코드를 요청하고, 전체 레코드 JSON을 받습니다. 세 데이터베이스 모두 같은 바이트입니다.</p>
        <h3>레이스</h3>
        <ul>
            <li>모든 레인이 같은 무작위 X 값 목록을 받습니다. 레인들은 번갈아 실행됩니다. X 하나가 세 레인에 차례로 가고, 라운드마다 첫 레인이 바뀌므로 어떤 데이터베이스도 머신을 두고 다른 데이터베이스와 경쟁하지 않습니다.</li>
            <li>레인의 시간은 자기 쿼리 시간의 합입니다. 차트는 각 레인을 자기 시간 기준으로 그리고, 레인들은 합계 순서대로 끝납니다.</li>
            <li>시계가 시작되기 전에 모든 레인이 워밍업 쿼리 20개에 응답합니다.</li>
            <li>쿼리당 시간은 요청을 보낸 때부터 디코딩된 레코드를 받을 때까지이며, 이 서버에서 측정합니다.</li>
            <li>PostgreSQL과 MongoDB의 모든 응답을 DDBD의 응답과 비교합니다. 같은 레코드가 같은 순서여야 합니다.</li>
        </ul>
        <h3>모드와 경로</h3>
        <p><b>서버리스</b>: 이 페이지가 레이스를 직접 실행하고, 실제 앱 사용자가 기다리는 것처럼 모든 쿼리를 브라우저에서 측정합니다. 브라우저는
        PostgreSQL이나 MongoDB에 접속할 수 없으므로, 두 레인은 실제 앱처럼 동작합니다. 페이지가 앱 서버(이 벤치마크 서버의 일부)를 호출하면,
        앱 서버가 방문자의 세션을 확인하고 접근 규칙을 추가해 쿼리를 보냅니다. DDBD 레인의 스위치로 경로를 고릅니다. <b>직접</b>은 페이지가
        DDBD에 로그인해 중간 없이 직접 호출합니다. <b>앱 서버</b>는 다른 레인과 같은 경로로, 앱 서버가 방문자로 로그인한 연결에서 소켓(HTTP 없음)으로
        DDBD를 호출합니다.</p>
        <p><b>서버</b>: 벤치마크 서버가 모든 쿼리를 직접 보내고 응답을 이 페이지로 스트리밍하므로, 데이터베이스만 비교합니다. PostgreSQL과
        MongoDB에는 각자의 연결로, DDBD에는 <b>소켓</b>(HTTP 없음, 기본값) 또는 <b>HTTP</b>로 접속합니다.</p>
        <h3>각 데이터베이스가 확인하는 것</h3>
        <ul>
            <li><b>DDBD</b>는 요청마다 누가 요청하는지(세션 또는 에이전트 키, 요청자의 레벨)와 각 레코드를 읽을 수 있는지(작성자, 레벨,
            비공개 레코드, 권한 부여)를 확인합니다. 측정 시간에 둘 다 포함됩니다.</li>
            <li><b>PostgreSQL과 MongoDB</b>는 둘 다 확인하지 않습니다. 앱이 데이터베이스 계정 하나로 한 번 접속해 모든 쿼리에 접근 규칙
            (<code>level &lt;= L</code>)을 추가하고, 방문자가 누구인지 확인하는 일은 앱(여기서는 벤치마크 서버, 서버리스 모드에서는 앱 서버)이 맡습니다.</li>
        </ul>
        <h3>인덱스</h3>
        <p>PostgreSQL ${esc(info.versions.pg)}:</p><pre>${esc(info.indexes.pg.join(";\n"))};</pre>
        <p>MongoDB ${esc(info.versions.mongo)}:</p><pre>${esc(info.indexes.mongo.join("\n"))}</pre>
        <p>DDBD ${esc(info.versions.ddbd)}는 인덱스 설정이 필요 없습니다. 작성자가 레코드를 저장할 때 인덱스와 태그를 지정합니다.</p>
        <h3>예상 결과</h3>
        <ul>
            <li>서버리스, DDBD 직접: 페이지가 DDBD를 직접 호출하고 PostgreSQL과 MongoDB는 중간에 앱 서버가 필요하므로, 보통 DDBD가 먼저 끝납니다.</li>
            <li>같은 경로(모든 레인이 앱 서버 경유, 또는 서버 모드에서 DDBD 소켓)에서는 DDBD와 PostgreSQL이 비슷하고, 보통 PostgreSQL이 조금 빠릅니다. 방문자가 모든 레코드를 읽을 수 있을 때 차이가 가장 큽니다. MongoDB는 둘보다 느립니다.</li>
            <li>DDBD의 쿼리는 모든 방문자에게 같은 짧은 JSON이고 인덱스 설정이 필요 없습니다. 전문가 SQL은 방문자가 읽을 수 있는 접근 레벨마다 하위 쿼리가 하나씩 필요하고, 사용 중인 모든 레벨을 나열해야 합니다.</li>
        </ul>
        <p>머신: ${esc(info.machine.cpu || "")}, CPU ${info.machine.cpus}개, 메모리 ${info.machine.memory_gb} GB. 더 많은 경우(쿼리 6종, 모든 접근 레벨, 양방향)를 한 번에 보려면 <code>npm run bench</code>를 실행하세요.</p>`;
}

// ---------- start-up ----------

async function init() {
    info = await (await fetch("/api/info")).json();
    const versions = `DDBD ${info.versions.ddbd} · PostgreSQL ${info.versions.pg} · MongoDB ${info.versions.mongo}`;
    $("#dataset").textContent = tr(
        `${fmt(info.records)} records in each database, the same data in all three. ${versions}`,
        `데이터베이스마다 레코드 ${fmt(info.records)}개, 세 곳 모두 같은 데이터. ${versions}`,
    );
    if (!info.tags.includes(params.tag)) params.tag = info.tags[0];
    buildLanes();
    seg($("#tag"), info.tags.map((t) => ({ v: t, label: t })), () => params.tag, (v) => (params.tag = v));
    seg($("#cond"), null, () => params.cond, (v) => (params.cond = v));
    seg(
        $("#level"),
        info.levels.map((l) => ({
            v: String(l.level),
            label: levelName(l.level),
            title:
                l.level === 0
                    ? tr("public records (level 00): no sign-in", "공개 레코드(레벨 00): 로그인 없음")
                    : tr(
                          `a visitor signed in at level ${String(l.level).padStart(2, "0")}: reads ${pct(shareOf(l.level))} of the records`,
                          `레벨 ${String(l.level).padStart(2, "0")}로 로그인한 방문자: 전체 레코드의 ${pct(shareOf(l.level))}를 읽음`,
                      ),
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
    $("#dataset").textContent = tr("Could not reach the benchmark server: ", "벤치마크 서버에 접속할 수 없습니다: ") + e.message;
});
