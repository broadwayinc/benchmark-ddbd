// DDBD's socket (DDBD 0.4.2 or newer, setting socket_port): the user API without HTTP. Only Node's built-in `net`.
// With no login the connection reads public records only (DDBD 0.4.3 or newer).
// One connection is one signed-in user. Each request is one line of JSON, {"method": ..., "body": ...}; each
// answer is one line of JSON, the same JSON the HTTP API answers with, in the order the requests were sent.
const net = require("net");

function ddbdSocket(port, login, host = "127.0.0.1") {
    const sock = net.connect(port, host);
    sock.setNoDelay(true);
    sock.setEncoding("utf8");
    const waiting = []; // one entry per request sent, oldest first
    let buf = "";
    let closed = null;
    sock.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            const w = waiting.shift();
            if (!w) continue;
            let answer;
            try {
                answer = JSON.parse(line);
            } catch (e) {
                w.reject(e);
                continue;
            }
            if (answer && answer.error) {
                const err = new Error(`DDBD ${w.method}: ${answer.error.message}`);
                err.code = answer.error.code;
                w.reject(err);
            } else w.resolve(answer);
        }
    });
    const fail = (e) => {
        closed = e || new Error("The connection to DDBD's socket closed.");
        while (waiting.length) waiting.shift().reject(closed);
    };
    sock.on("error", fail);
    sock.on("close", () => fail(closed));
    const send = (method, body) =>
        new Promise((resolve, reject) => {
            if (closed) return reject(closed);
            waiting.push({ method, resolve, reject });
            sock.write(JSON.stringify({ method, body }) + "\n");
        });
    // the connection is now this user; with no login it reads public records only
    const ready = login ? send("login", login) : Promise.resolve(null);
    return { send, ready, close: () => sock.end() };
}

module.exports = { ddbdSocket };
