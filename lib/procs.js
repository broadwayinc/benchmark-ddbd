// Starts and stops the three database servers. Each keeps its files in its own folder under config.DATA
// and writes its log next to it (ddbd.log, postgres.log, mongod.log).
const fs = require("fs");
const net = require("net");
const path = require("path");
const http = require("http");
const { spawn, execFileSync } = require("child_process");
const C = require("../config");

const DIR = {
    ddbd: path.join(C.DATA, "ddbd"),
    pg: path.join(C.DATA, "postgres"),
    mongo: path.join(C.DATA, "mongo"),
};
const LOG = {
    ddbd: path.join(C.DATA, "ddbd.log"),
    pg: path.join(C.DATA, "postgres.log"),
    mongo: path.join(C.DATA, "mongod.log"),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function need(name) {
    const bin = { ddbd: C.BIN.ddbd, pg: C.BIN.pg, mongo: C.BIN.mongod }[name];
    if (bin) return bin;
    const how = {
        ddbd: "DDBD was not found. Install it (see README.md) or set DDBD_BIN to the ddbd program.",
        pg: "PostgreSQL was not found. Install it (see README.md) or set PG_BIN to the folder holding pg_ctl.",
        mongo: "MongoDB was not found. Install it (see README.md) or set MONGOD_BIN to the mongod program.",
    }[name];
    throw new Error(how);
}

function portOpen(port) {
    return new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1");
        s.once("connect", () => (s.destroy(), resolve(true)));
        s.once("error", () => resolve(false));
    });
}

async function waitPort(port, what, ms = 60000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await portOpen(port)) return;
        await sleep(100);
    }
    throw new Error(`${what} did not start on port ${port} within ${ms / 1000} s. See its log in ${C.DATA}.`);
}

function background(bin, args, logFile) {
    const out = fs.openSync(logFile, "a");
    const child = spawn(bin, args, { detached: true, stdio: ["ignore", out, out] });
    child.unref();
    fs.closeSync(out);
    return child;
}

// ---------- DDBD ----------

function ddbdAdmin(args, stdin) {
    return execFileSync(need("ddbd"), ["admin", "--data", DIR.ddbd, ...args], {
        input: stdin,
        encoding: "utf8",
    });
}

// Turns on DDBD's Web Admin with this password (only the operating-system user can, through the admin socket).
function setWebAdminPassword(password) {
    ddbdAdmin(["web-password", "--password", password]);
}

async function startDdbd() {
    need("ddbd");
    if (!fs.existsSync(path.join(DIR.ddbd, "ddbd.toml")))
        throw new Error(`No DDBD data in ${DIR.ddbd}. Run "npm run setup" first.`);
    if (await portOpen(C.PORTS.ddbd)) return false;
    const toml = path.join(DIR.ddbd, "ddbd.toml");
    if (fs.existsSync(toml)) fs.writeFileSync(toml, ddbdSettings(fs.readFileSync(toml, "utf8")));
    background(C.BIN.ddbd, ["start", "--data", DIR.ddbd], LOG.ddbd);
    await waitPort(C.PORTS.ddbd, "DDBD");
    return true;
}

// The benchmark's settings in ddbd.toml: the same block cache as the other databases' caches, and the
// screen's own address in cors_origins, so its page may call DDBD straight from the browser (serverless
// mode; DDBD 0.4.1 or newer reads this setting, older versions ignore it).
function ddbdSettings(text) {
    const origins = [`http://localhost:${C.PORTS.web}`, `http://127.0.0.1:${C.PORTS.web}`];
    let out = text.replace(/^block_cache_mb = \d+$/m, `block_cache_mb = ${C.CACHE_MB}`);
    // top-level keys, kept before the first [table]
    const set = (key, value) => {
        out = out.replace(new RegExp(`^${key} = (\\[[^\\]]*\\]|.*)\\n?`, "m"), "");
        const table = out.search(/^\[/m);
        const line = `${key} = ${value}\n`;
        out = table === -1 ? out + line : out.slice(0, table) + line + out.slice(table);
    };
    set("cors_origins", `[${origins.map((o) => JSON.stringify(o)).join(", ")}]`);
    // DDBD's socket, on this machine only: the app server and the Server-mode race use it (DDBD 0.4.2 or newer)
    set("socket_port", String(C.PORTS.ddbdSocket));
    set("socket_bind", '"127.0.0.1"');
    return out;
}

async function stopDdbd() {
    if (!(await portOpen(C.PORTS.ddbd))) return;
    try {
        execFileSync(need("ddbd"), ["stop", "--data", DIR.ddbd], { stdio: "ignore" });
    } catch {
        /* already stopping */
    }
    const end = Date.now() + 60000;
    while ((await portOpen(C.PORTS.ddbd)) && Date.now() < end) await sleep(100);
}

function ddbdPid() {
    // The server writes no pid file; find it by its command line.
    try {
        const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
        for (const line of out.split("\n")) {
            if (line.includes(" start") && line.includes(DIR.ddbd)) return Number(line.trim().split(/\s+/)[0]);
        }
    } catch {
        /* ps not available */
    }
    return null;
}

// Waits until the DDBD process has used no CPU for `quietMs`, so RocksDB has finished sorting a fresh
// load into place before anything is measured.
async function waitDdbdIdle(quietMs = 5000, maxMs = 15 * 60000) {
    const pid = ddbdPid();
    if (!pid) return;
    const cpu = () => {
        try {
            const t = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
            return t.split(/[:-]/).reduce((a, v) => a * 60 + parseFloat(v), 0);
        } catch {
            return null;
        }
    };
    let last = cpu();
    let quietSince = Date.now();
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
        await sleep(1000);
        const now = cpu();
        if (now === null) return;
        if (now - last > 0.02) quietSince = Date.now();
        last = now;
        if (Date.now() - quietSince >= quietMs) return;
    }
}

// ---------- PostgreSQL ----------

function pg(bin) {
    return path.join(need("pg"), bin);
}

function initPostgres() {
    fs.rmSync(DIR.pg, { recursive: true, force: true });
    execFileSync(pg("initdb"), ["-D", DIR.pg, "-U", "bench", "--auth=trust", "-E", "UTF8", "--locale=C"], {
        stdio: "ignore",
    });
    writePgSettings();
}

const PG_MARK = "# benchmark settings";

// The settings block at the end of postgresql.conf, rewritten before every start so it follows CACHE_MB.
function writePgSettings() {
    const conf = path.join(DIR.pg, "postgresql.conf");
    let text = fs.readFileSync(conf, "utf8");
    if (text.includes(PG_MARK)) text = text.slice(0, text.indexOf(PG_MARK));
    text +=
        [
            PG_MARK + ": the same cache memory as the other databases, no JIT for short queries,",
            "# and every query is planned for its own values",
            `port = ${C.PORTS.pg}`,
            "listen_addresses = '127.0.0.1'",
            "unix_socket_directories = ''",
            `shared_buffers = ${C.CACHE_MB}MB`,
            `effective_cache_size = ${C.CACHE_MB * 2}MB`,
            "jit = off",
            "plan_cache_mode = force_custom_plan",
            "max_wal_size = 4GB",
        ].join("\n") + "\n";
    fs.writeFileSync(conf, text);
}

async function startPostgres() {
    if (!fs.existsSync(path.join(DIR.pg, "PG_VERSION")))
        throw new Error(`No PostgreSQL data in ${DIR.pg}. Run "npm run setup" first.`);
    if (await portOpen(C.PORTS.pg)) return false;
    writePgSettings();
    execFileSync(pg("pg_ctl"), ["-D", DIR.pg, "-l", LOG.pg, "-w", "-t", "120", "start"], { stdio: "ignore" });
    await waitPort(C.PORTS.pg, "PostgreSQL");
    return true;
}

function stopPostgres() {
    if (!fs.existsSync(path.join(DIR.pg, "postmaster.pid"))) return;
    try {
        execFileSync(pg("pg_ctl"), ["-D", DIR.pg, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
    } catch {
        /* not running */
    }
}

const pgUrl = () => `postgres://bench@127.0.0.1:${C.PORTS.pg}/postgres`;

// ---------- MongoDB ----------

async function startMongo() {
    need("mongo");
    fs.mkdirSync(DIR.mongo, { recursive: true });
    if (await portOpen(C.PORTS.mongo)) return false;
    background(
        C.BIN.mongod,
        [
            "--dbpath", DIR.mongo,
            "--port", String(C.PORTS.mongo),
            "--bind_ip", "127.0.0.1",
            "--wiredTigerCacheSizeGB", String(Math.max(0.25, C.CACHE_MB / 1024).toFixed(2)),
            "--pidfilepath", path.join(C.DATA, "mongod.pid"),
            "--logpath", LOG.mongo,
            "--logappend",
            "--quiet",
        ],
        "/dev/null",
    );
    await waitPort(C.PORTS.mongo, "MongoDB");
    return true;
}

async function stopMongo() {
    const pidFile = path.join(C.DATA, "mongod.pid");
    if (!fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    try {
        process.kill(pid, "SIGTERM");
    } catch {
        fs.rmSync(pidFile, { force: true });
        return;
    }
    const end = Date.now() + 60000;
    while (Date.now() < end) {
        try {
            process.kill(pid, 0);
        } catch {
            break;
        }
        await sleep(100);
    }
    fs.rmSync(pidFile, { force: true });
}

const mongoUrl = () => `mongodb://127.0.0.1:${C.PORTS.mongo}/?directConnection=true`;

// ---------- all three ----------

async function startAll(log = console.log) {
    fs.mkdirSync(C.DATA, { recursive: true });
    const started = [];
    if (await startDdbd()) started.push("ddbd");
    log(`DDBD        http://127.0.0.1:${C.PORTS.ddbd}`);
    if (await startPostgres()) started.push("pg");
    log(`PostgreSQL  127.0.0.1:${C.PORTS.pg}`);
    if (await startMongo()) started.push("mongo");
    log(`MongoDB     127.0.0.1:${C.PORTS.mongo}`);
    return started;
}

async function stopAll(which = ["ddbd", "pg", "mongo"]) {
    if (which.includes("ddbd")) await stopDdbd();
    if (which.includes("pg")) stopPostgres();
    if (which.includes("mongo")) await stopMongo();
}

// A small JSON-over-HTTP client for DDBD with one kept-alive connection.
function ddbdClient() {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    return function call(method, body, token) {
        return new Promise((resolve, reject) => {
            const data = Buffer.from(JSON.stringify(body));
            const headers = { "Content-Type": "application/json", "Content-Length": data.length };
            if (token) headers.Authorization = "Bearer " + token;
            const req = http.request(
                { host: "127.0.0.1", port: C.PORTS.ddbd, path: "/v1/" + method, method: "POST", headers, agent },
                (res) => {
                    const chunks = [];
                    res.on("data", (c) => chunks.push(c));
                    res.on("end", () => {
                        try {
                            const out = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                            if (out && out.error) {
                                const e = new Error(`DDBD ${method}: ${out.error.message || JSON.stringify(out.error)}`);
                                e.status = res.statusCode;
                                e.code = out.error.code;
                                reject(e);
                            } else resolve(out);
                        } catch (e) {
                            reject(e);
                        }
                    });
                },
            );
            req.on("error", reject);
            req.end(data);
        });
    };
}

module.exports = {
    DIR, LOG, sleep, portOpen, ddbdAdmin, setWebAdminPassword, startDdbd, stopDdbd, waitDdbdIdle,
    initPostgres, startPostgres, stopPostgres, pgUrl, startMongo, stopMongo, mongoUrl,
    startAll, stopAll, ddbdClient,
};
