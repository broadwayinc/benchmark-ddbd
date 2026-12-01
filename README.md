# DDBD benchmark screen

A live benchmark for exhibitions, running on one computer (localhost). One screen, three lanes, the same
question asked of three databases, taking turns:

> the **100** records tagged **A** whose number is nearest above (or below) **X**, that **this visitor may read**

The first line of the screen sets the question: how many records each query asks for (10, 50, 100, 500 or
1,000; 500 by default), the tag, and above or below X. The screen starts with 500 records per query, 1,000
queries per lane, public records, and Serverless mode with DDBD called directly, PostgreSQL in the typical lane
and MongoDB in the expert lane.

| Lane | Database | Query |
|---|---|---|
| 1 | DDBD | the JSON query; the visitor signs in, and DDBD applies the access rule itself |
| 2 | PostgreSQL or MongoDB | the **typical** query an app developer writes, with the access rule `level <= L` added by the app |
| 3 | PostgreSQL or MongoDB | the **expert** query: one sub-query per access level the visitor may read, merged |

Press **Start**. Each lane gets the same list of random X values, and the lanes take turns: each X goes to
the three lanes one after another, the first lane changing every round, so no database competes with
another for the machine (as in `npm run bench`). A lane's time is the sum of its own query times. The
terminals print the records as they arrive, the chart draws each lane's queries against its own time, and
the result table shows the median, p95 and total time of each lane; the lanes finish in the order of that
total. Every answer
from lanes 2 and 3 is checked against DDBD's: the same records in the same order.

## Serverless mode (the default) and Server mode

The **Mode** switch on the screen picks who sends the queries.

- **Serverless** (the default): the page itself runs the race and times every query in the browser, the
  way an app's users wait for it.
  - **PostgreSQL and MongoDB**: a browser cannot talk to them, so their lanes go the way a real app must.
    The page calls an app server (`lib/appapi.js`, part of the benchmark server), which checks the
    visitor's session, adds the access rule, sends the query and returns the records as JSON.
  - **DDBD**, by the switch on its lane:
    - **Direct** (the default): the page signs in to DDBD as the visitor and calls it itself over HTTP.
      Nothing sits in between: DDBD checks the token and the access rule itself.
    - **App server**: the same route as the other lanes. The app server calls DDBD over its socket (no
      HTTP), on a connection signed in once as the visitor, so DDBD still applies the access rule itself.
- **Server**: the benchmark server sends every query itself and streams the answers to the page. This
  compares the databases alone. It reaches PostgreSQL and MongoDB through their own connections, and DDBD,
  by the switch on its lane, over its **Socket** (the default: no HTTP, like the others) or over **HTTP**.

The benchmark needs **DDBD 0.4.3 or newer**:

- The page (port 5173) and DDBD (port 17400) are different addresses to a browser, so DDBD must allow the
  page with its `cors_origins` setting.
- The socket is DDBD's user API without HTTP: one connection is one signed-in user, each request and
  answer is one line of JSON, read and written with Node's built-in `net` module (`lib/ddbdsocket.js`),
  no extra package.
- Public records (the screen's default): a query that names level `00` is answered with no sign-in, no session
  lookup and no record check, so DDBD reads them on the same terms as PostgreSQL and MongoDB.

`npm start` writes both into `data/ddbd/ddbd.toml` before it starts DDBD: the screen's addresses
(`http://localhost:5173` and `http://127.0.0.1:5173`) and the socket on `127.0.0.1:17403`. Open the screen
at one of those two addresses.

## 1. Install

Everything runs on one machine: macOS (Apple Silicon or Intel) or Linux (x86_64 or arm64). On Windows, use
WSL 2 with Ubuntu and install everything below inside Ubuntu, Node.js included, following the Linux rows: a
Node.js installed in Windows also shows up in WSL, but it cannot run the benchmark from a WSL folder. You need about
4 GB of free disk space and 4 GB of free memory for the 1,000,000 records. Only the programs of each database
are used: the benchmark starts its own servers, on its own ports, with their data in `data/`. Nothing is
installed as a service, and a PostgreSQL or MongoDB you already run is not touched.

### Node.js 18 or later

| | |
|---|---|
| macOS | `brew install node` |
| Ubuntu / Debian | `curl -fsSL https://deb.nodesource.com/setup_22.x \| sudo -E bash -` then `sudo apt install -y nodejs` (the `nodejs` in Ubuntu 22.04's own list is too old) |

Check: `node --version` prints `v18` or higher, and `which node npm` shows `/usr/bin/...` or another
Linux path. In WSL, a path starting with `/mnt/c/` is the Windows Node.js: install the Linux one as above,
then run `hash -r`.

### DDBD 0.4.3 or later

| | |
|---|---|
| macOS | `brew install broadwayinc/ddbd/ddbd` (later: `brew upgrade ddbd`) |
| Linux | `curl -fsSL https://cdn.broadwayinc.com/get/ddbd/v1 \| sudo sh` (installs `/usr/local/bin/ddbd`; run it again to upgrade) |

Check: `ddbd version` prints `ddbd 0.4.3` or higher. To use another build, for example one not released yet,
set `DDBD_BIN=/path/to/ddbd` when you run the commands below.

### PostgreSQL 14 or later

| | |
|---|---|
| macOS | `brew install postgresql@16` (do not start it as a service; the benchmark runs its own) |
| Ubuntu / Debian | `sudo apt install -y postgresql` (this also starts a system server on port 5432; the benchmark does not use it, and `sudo systemctl disable --now postgresql` stops it if you want) |

The benchmark looks for `initdb`, `pg_ctl` and `postgres` on the PATH, in Homebrew's
`/opt/homebrew/opt/postgresql@<version>/bin` and `/usr/local/opt/postgresql@<version>/bin`, in apt's
`/usr/lib/postgresql/<version>/bin`, and in `Postgres.app`. Elsewhere: `PG_BIN=/folder/with/pg_ctl`.

### MongoDB 7 or later

| | |
|---|---|
| macOS | `brew tap mongodb/brew` then `brew install mongodb-community` (do not start it as a service) |
| Linux | MongoDB's own package list: follow https://www.mongodb.com/docs/manual/administration/install-on-linux/ for your distribution (the package `mongodb-org-server` is enough). Or download the server `.tgz` for your distribution from https://www.mongodb.com/try/download/community and copy its `bin/mongod` to `vendor/mongodb/bin/mongod` in this folder |

The benchmark looks for `mongod` in `vendor/mongodb/bin/` and on the PATH. Elsewhere: `MONGOD_BIN=/path/to/mongod`.

## 2. Set up (once)

```bash
$ cd benchmark-ddbd
$ npm install          # the PostgreSQL and MongoDB drivers for Node.js
$ npm run setup        # makes the 1,000,000 records and loads them into all three databases
```

`npm run setup` takes about 10 to 15 minutes on a laptop. It prints each database's progress and ends with
`Done. Start the benchmark screen with: npm start`. It can be run again at any time: it starts from empty
data and makes the same records again. Another size: `npm run setup -- 100000`.

After loading, each database is settled before anything is measured: PostgreSQL gets `VACUUM ANALYZE` and
`CHECKPOINT`, and DDBD gets `ddbd admin compact`, which rewrites its files into one sorted run (DDBD 0.4.5 or
newer; an older DDBD skips it and says so).

## 3. Run

```bash
$ npm start
```

It starts the three databases, gives each the same cache memory (a sixth of the machine's memory, from
256 MB to 2 GB), and warms each cache by reading all the records once, so no lane starts cold. It prints
`Warming each database's cache before measuring` and a `ready in <seconds>` line per database; those
times are not part of the results (DDBD's warm-up sends every record back through its API, the others'
only count inside the database). That takes a minute or two. When it prints `Benchmark screen: http://localhost:5173`, open that address in a browser
on the same machine and press **Start** (or the space bar). `F` toggles full screen.

The screen's header has a **DDBD Web Admin** link to DDBD's own admin, served by DDBD at
`http://127.0.0.1:17400`. `npm start` turns it on with the password `skapi123` and prints both when it is
ready (another password: `DDBD_ADMIN_PASSWORD=<password> npm start`, at least 8 characters). DDBD listens
on 127.0.0.1 only here, so the admin opens on this computer only.

The presentation `ddbd.html` shows this screen on its **05 · Live benchmark** slide (from
`http://localhost:5173`, so run `npm start` first on the computer that shows the presentation; another
address: `ddbd.html?bench=http://<host>:<port>/`). In auto play the slide runs one race with the screen's
defaults (PostgreSQL and MongoDB in the other two lanes), waits 1 second after it finishes and moves on. While
paused, press **Start** on the screen to run one yourself. Without the benchmark server the slide says how to
start it and auto play moves on after 10 seconds.

`Ctrl+C` stops the screen and the databases it started. If something was left running (for example after a
crash), `npm run stop` stops the databases.

Ports: the screen 5173, DDBD 17400 (HTTP) and 17403 (socket), PostgreSQL 17401, MongoDB 17402, all on
127.0.0.1 only. To change them: `WEB_PORT`, `DDBD_PORT`, `DDBD_SOCKET_PORT`, `PG_PORT`, `MONGO_PORT`. The data folder: `BENCH_DATA` (default `data/`).

## The data set

`npm run setup` makes 1,000,000 records (seeded, so every machine gets the same ones) and loads the same
records into all three databases:

- a unique random number from 1 to 1,000,000,000 (`num`)
- one tag out of ten, `A` to `J`
- an access level set by the writer: `00` on 0.1% of the records, `01` on 0.9%, `02` on 9%, `03` on 90%

A visitor at level L may read every record at level L or below, so the four visitors (`visitor00` to
`visitor03`) may read 0.1%, 1%, 10% and 100% of the records. The "Visitor may read" switch picks one.

DDBD receives every record through its normal API. PostgreSQL and MongoDB receive the record JSON exactly
as DDBD stored it, plus the fields the query filters on as their own columns, so all three answer with the
same full records.

Indexes (the best for this query; the planner picks between them):

```sql
-- PostgreSQL
CREATE INDEX records_tag_num_level ON records (tag, num, level);   -- typical query
CREATE INDEX records_tag_level_num ON records (tag, level, num);   -- expert query
```

```js
// MongoDB
db.records.createIndex({ tag: 1, num: 1, level: 1 })   // typical query
db.records.createIndex({ tag: 1, level: 1, num: 1 })   // expert query
```

DDBD needs no index set-up: the writer names the index (`num`) and the tag when saving a record.

## What to expect

Measured with DDBD 0.4.5, PostgreSQL 16.2 and MongoDB 8.0.4 on a 2-CPU Linux machine. A laptop gives other
times; run the screen and `npm run bench` there before quoting numbers.

- **Serverless, DDBD Direct**: DDBD answers the page itself, while PostgreSQL and MongoDB answer through the
  app server, so DDBD usually finishes first. In a Public race of 200 queries it was about 1.1 times faster
  than PostgreSQL and MongoDB.
- **The same route for everyone** (Serverless with DDBD via the app server, or Server mode with DDBD over
  its socket): DDBD and PostgreSQL are close. Median times for a page of 50 records, `npm run bench`, the
  databases taking turns (number above X / below X):

  | Records | DDBD socket | DDBD HTTP | PostgreSQL typical | PostgreSQL expert | MongoDB typical | MongoDB expert |
  |---|---|---|---|---|---|---|
  | Public | 1.28 / 1.56 | 2.08 / 2.22 | 1.42 / 1.52 | 1.31 / 1.40 | 3.05 / 2.99 | 3.10 / 3.18 |
  | Access 1 | 1.74 / 1.89 | 2.60 / 2.74 | 2.51 / 2.35 | 1.91 / 1.83 | 4.98 / 4.90 | 4.81 / 4.74 |
  | Access 2 | 1.71 / 1.93 | 2.43 / 2.69 | 1.66 / 1.81 | 2.00 / 2.04 | 4.84 / 5.19 | 5.33 / 5.61 |
  | Access 3 | 1.71 / 2.36 | 2.32 / 3.34 | 1.49 / 2.03 | 1.82 / 2.31 | 3.06 / 4.08 | 5.75 / 7.78 |

  Over its socket DDBD answers about 0.8 ms sooner than over HTTP. At Public, where nobody checks anything, DDBD
  answers sooner than PostgreSQL above X (1.28 against 1.42 and 1.31 ms) and about the same or a little later below
  X (1.56 against 1.52 and 1.40 ms); MongoDB takes about twice as long. With 10,000 and 100,000 records DDBD is the
  fastest at Public both ways. At Access 1 to 3 DDBD also checks the session and every record, and still beats
  MongoDB everywhere and PostgreSQL's typical query at Access 1 (1.74 against 2.51 ms); elsewhere it is within
  about 0.3 ms of PostgreSQL.
- **What each database checks**: on every request DDBD itself checks who is asking (the session or agent key,
  and the caller's level) and whether each record may be read by them, and its times include both. PostgreSQL
  and MongoDB check neither: the app connects once with one database account, checks the visitor itself and
  adds the access rule (`level <= L`) to every query.
- **Public** (the default): the records at level 0, which anyone may read. DDBD answers a query that names level
  `00` with no sign-in, no session lookup and no record check (DDBD 0.4.3 or newer); PostgreSQL and MongoDB read
  them with one plain query on `level = 0`. Nothing is checked anywhere, so this is the like-for-like comparison.
  Access 1 to 3 are a visitor signed in at that level, where DDBD's times include its checks.
- **The queries**: DDBD's is the same short JSON query for every visitor and needs no index set-up. The
  expert SQL needs one sub-query per access level the visitor may read, and must list every level in use.
  The screen shows each lane's query with its length.

## A measurement without the race

The screen takes turns between three lanes. For more cases at once, `npm run bench` takes turns between
all six queries: every X goes to all six (DDBD over its
socket and over HTTP, PostgreSQL typical and expert, MongoDB typical and expert) one at a time in a rotating order, for every visitor and both
directions, and prints the median and p95 times. Results go to `data/bench-results.json`.

```bash
$ npm run bench            # 300 queries per case
$ npm run bench -- 1000
```

## When something does not work

| what you see | what to do |
|---|---|
| `UNC paths are not supported` and `Cannot find module 'C:\Windows\setup.js'` (on Windows, in WSL) | `npm` is the Windows one: install Node.js inside WSL (section 1), run `hash -r`, then `rm -rf node_modules` and `npm install` again |
| `No data set in .../data. Run "npm run setup" first.` | run `npm run setup` |
| `DDBD was not found` / `PostgreSQL was not found` / `MongoDB was not found` | install it (section 1), or set `DDBD_BIN`, `PG_BIN` or `MONGOD_BIN` |
| `Port 17400, meant for DDBD, is used by another program` | stop that program, or set another port (`DDBD_PORT`, `PG_PORT`, `MONGO_PORT`) |
| `DDBD 0.4.2 is too old for this benchmark: it needs DDBD 0.4.3 or newer` when starting | install DDBD 0.4.3 or newer (section 1), or point `DDBD_BIN` at a 0.4.3 build |
| On the screen: `This page could not reach DDBD at http://127.0.0.1:17400/v1` | DDBD is older than 0.4.2, or the screen was opened at another address than `http://localhost:5173` or `http://127.0.0.1:5173` |
| A database's log | `data/ddbd.log`, `data/postgres.log`, `data/mongod.log` |

## Files

| File | What it does |
|---|---|
| `config.js` | ports, data folder, data set shape, cache size, where the database programs are |
| `setup.js` | makes the records and loads all three databases, with their indexes |
| `server.js` | starts the databases, serves the screen, runs the Server-mode race and streams it to the page |
| `lib/appapi.js` | the app server of Serverless mode (session check, access rule, query), for PostgreSQL, MongoDB and DDBD |
| `lib/ddbdsocket.js` | the connection to DDBD's socket: one JSON line per request and per answer, with Node's built-in `net` |
| `lib/engines.js` | the exact query each lane sends (the same text the screen shows) |
| `lib/procs.js` | starts and stops DDBD, PostgreSQL and MongoDB, and writes DDBD's benchmark settings |
| `lib/warm.js` | warms each database's cache (reads every record once) before anything is measured |
| `bench.js` | the turn-taking measurement |
| `ddbd.html` | the DDBD presentation; its Live benchmark slide shows the screen (`?embed`) and runs its races |
| `public/` | the screen; `public/race-worker.js` runs the Serverless-mode race in a browser worker thread |
| `vendor/` | optional local copies of the database programs (not needed when they are installed) |
