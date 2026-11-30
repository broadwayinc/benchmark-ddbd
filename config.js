// Settings for the benchmark. Every value can be changed with an environment variable.
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = __dirname;

function executable(p) {
    try {
        fs.accessSync(p, fs.constants.X_OK);
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

function onPath(name) {
    for (const dir of (process.env.PATH || "").split(path.delimiter)) {
        if (dir && executable(path.join(dir, name))) return path.join(dir, name);
    }
    return null;
}

// Folders that may hold PostgreSQL's programs (initdb, pg_ctl, postgres), newest version first.
function postgresDirs() {
    const out = [path.join(ROOT, "vendor", "pgserver", "pginstall", "bin")];
    const globbed = (parent, re) => {
        try {
            return fs
                .readdirSync(parent)
                .filter((n) => re.test(n))
                .sort((a, b) => parseFloat(b.replace(/\D+/, "")) - parseFloat(a.replace(/\D+/, "")))
                .map((n) => path.join(parent, n, "bin"));
        } catch {
            return [];
        }
    };
    out.push(...globbed("/opt/homebrew/opt", /^postgresql@\d+$/));
    out.push(...globbed("/usr/local/opt", /^postgresql@\d+$/));
    out.push(...globbed("/usr/lib/postgresql", /^\d+$/));
    out.push(...globbed("/Applications/Postgres.app/Contents/Versions", /^\d+$/));
    return out;
}

function findPostgres() {
    if (process.env.PG_BIN) return process.env.PG_BIN;
    for (const dir of postgresDirs()) if (executable(path.join(dir, "pg_ctl"))) return dir;
    const ctl = onPath("pg_ctl");
    return ctl ? path.dirname(ctl) : null;
}

function findMongod() {
    if (process.env.MONGOD_BIN) return process.env.MONGOD_BIN;
    const vendored = path.join(ROOT, "vendor", "mongodb", "bin", "mongod");
    if (executable(vendored)) return vendored;
    return onPath("mongod");
}

module.exports = {
    ROOT,
    // Where the three databases keep their files.
    DATA: process.env.BENCH_DATA || path.join(ROOT, "data"),
    // How many records `npm run setup` loads into each database.
    RECORDS: Number(process.env.BENCH_RECORDS || 1_000_000),
    PORTS: {
        web: Number(process.env.WEB_PORT || 5173),
        ddbd: Number(process.env.DDBD_PORT || 17400),
        // DDBD's socket (the user API without HTTP), turned on by npm start
        ddbdSocket: Number(process.env.DDBD_SOCKET_PORT || 17403),
        pg: Number(process.env.PG_PORT || 17401),
        mongo: Number(process.env.MONGO_PORT || 17402),
    },
    BIN: {
        ddbd: process.env.DDBD_BIN || onPath("ddbd"),
        pg: findPostgres(),
        mongod: findMongod(),
    },
    // Every database gets the same cache memory: a sixth of the machine each, from 256 MB to 2 GB
    // (PostgreSQL shared_buffers, MongoDB WiredTiger cache, DDBD RocksDB block cache).
    CACHE_MB: Number(process.env.BENCH_CACHE_MB) || Math.max(256, Math.min(2048, Math.floor(os.totalmem() / 2 ** 20 / 6))),
    // The data set.
    COLLECTION: "items",
    TAGS: ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"],
    // Access levels and the share of the records written at each: a visitor at level L may read
    // every record at level L or below.
    LEVELS: [
        { level: 0, share: 0.001 },
        { level: 1, share: 0.009 },
        { level: 2, share: 0.09 },
        { level: 3, share: 0.9 },
    ],
    PAGE: 50,
    visitor: (level) => ({ username: `visitor${String(level).padStart(2, "0")}`, password: `visitor-${level}-pass` }),
    LOADER: { username: "loader", password: "loader-pass" },
    // DDBD's Web Admin (served at http://127.0.0.1:<DDBD port>/), turned on by npm start with this password
    DDBD_ADMIN_PASSWORD: process.env.DDBD_ADMIN_PASSWORD || "skapi123",
};
