#!/usr/bin/env node

// src/hooks/client.ts
import { existsSync } from "node:fs";

// src/shared/ipc-client.ts
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
function untrustedSocket(socketPath) {
  if (typeof process.getuid !== "function") return void 0;
  const uid = process.getuid();
  let dir;
  let sock;
  try {
    dir = lstatSync(dirname(socketPath));
    sock = lstatSync(socketPath);
  } catch {
    return void 0;
  }
  if (dir.isSymbolicLink() || !dir.isDirectory()) return "its directory is not a plain directory";
  if (dir.uid !== uid) return "its directory belongs to another user";
  if ((dir.mode & 63) !== 0) return "its directory is open to other users";
  if (sock.isSymbolicLink() || !sock.isSocket()) return "it is not a socket";
  if (sock.uid !== uid) return "it belongs to another user";
  return void 0;
}
var IpcCallError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "IpcCallError";
  }
  code;
};
var MAX_LINE = 4194304;
var IpcClient = class _IpcClient {
  constructor(socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => {
      this.failAll(new IpcCallError("unavailable", "daemon connection closed"));
      const listeners = this.closeListeners;
      this.closeListeners = [];
      for (const l of listeners) l();
    });
    socket.on("error", (err) => this.failAll(new IpcCallError("unavailable", err.message)));
  }
  socket;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  buffer = "";
  closed = false;
  closeListeners = [];
  /** True once the connection closed or failed; every later call rejects. */
  get isClosed() {
    return this.closed;
  }
  /** Runs once when the socket closes (daemon exit, restart or close()). */
  onClose(listener) {
    if (this.socket.destroyed) listener();
    else this.closeListeners.push(listener);
  }
  static connect(socketPath, timeoutMs = 1500) {
    const bad = untrustedSocket(socketPath);
    if (bad) return Promise.reject(new IpcCallError("unavailable", `refusing the daemon socket: ${bad}`));
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new IpcCallError("unavailable", "daemon connect timeout"));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(new _IpcClient(socket));
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(new IpcCallError("unavailable", err.message));
      });
    });
  }
  /** timeoutMs 0 means wait forever (used for long holds bounded by the daemon). */
  call(method, params, timeoutMs = 1e4) {
    if (this.closed) return Promise.reject(new IpcCallError("unavailable", "daemon connection closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new IpcCallError("timeout", `daemon call ${method} timed out`));
      }, timeoutMs) : void 0;
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify({ id, method, params })}
`);
    });
  }
  close() {
    this.closed = true;
    this.socket.end();
    this.socket.destroy();
  }
  onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) {
      this.failAll(new IpcCallError("too_large", "daemon response too large"));
      this.socket.destroy();
      return;
    }
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim()) this.onLine(line);
      nl = this.buffer.indexOf("\n");
    }
  }
  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.ok === true) p.resolve(msg.result);
    else
      p.reject(
        new IpcCallError(
          typeof msg.error?.code === "string" ? msg.error.code : "internal",
          typeof msg.error?.message === "string" ? msg.error.message : "daemon error"
        )
      );
  }
  failAll(err) {
    this.closed = true;
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }
};

// src/shared/paths.ts
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
function officematesHome(env = process.env) {
  return env.OFFICEMATES_HOME || join(homedir(), ".officemates");
}
function daemonSocketPath(home = officematesHome()) {
  const preferred = join(home, "run", "daemon.sock");
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const tag = createHash("sha256").update(home).digest("hex").slice(0, 10);
  return join("/tmp", `officemates-${uid}-${tag}`, "daemon.sock");
}
function homePaths(home = officematesHome()) {
  return {
    home,
    config: join(home, "config.json"),
    key: join(home, "device.key"),
    peers: join(home, "peers.json"),
    agents: join(home, "agents.json"),
    stateDir: join(home, "state"),
    inboxDir: join(home, "state", "inbox"),
    logsDir: join(home, "logs"),
    daemonLog: join(home, "logs", "daemon.log"),
    runDir: join(home, "run"),
    pidFile: join(home, "run", "daemon.pid"),
    lockFile: join(home, "run", "daemon.lock"),
    residentDir: join(home, "resident"),
    socket: daemonSocketPath(home)
  };
}

// src/hooks/client.ts
var STDIN_MAX = 8 * 1024 * 1024;
var LISTEN_MAX_MS = 12 * 60 * 60 * 1e3;
var LISTEN_NEVER_CONNECTED_MS = 8e3;
var LISTEN_RECONNECT_MS = 12e4;
var ENV_KEYS = {
  OFFICEMATES_AGENT_ID: 40,
  CLAUDE_PID: 20,
  CLAUDE_CODE_SESSION_ID: 100,
  CLAUDE_PROJECT_DIR: 4096,
  CLAUDE_CODE_ENTRYPOINT: 40,
  CLAUDE_CODE_SESSION_ATTENDED: 8,
  CURSOR_VERSION: 40
};
function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (data.length > STDIN_MAX) {
        data = "";
        finish();
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}
function pickEnv() {
  const env = {};
  for (const [k, max] of Object.entries(ENV_KEYS)) {
    const v = process.env[k];
    if (v && v.length <= max) env[k] = v;
  }
  return env;
}
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function emit(answer) {
  if (answer?.stdout) process.stdout.write(answer.stdout);
  if (answer?.stderr) process.stderr.write(answer.stderr);
  return answer?.exitCode === 2 ? 2 : 0;
}
async function runListen(payload, opts = {}) {
  const home = officematesHome();
  if (!existsSync(homePaths(home).config)) return 0;
  const neverConnectedMs = opts.neverConnectedMs ?? LISTEN_NEVER_CONNECTED_MS;
  const reconnectMs = opts.reconnectMs ?? LISTEN_RECONNECT_MS;
  const deadline = Date.now() + LISTEN_MAX_MS;
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : void 0;
  let backoff = 1e3;
  let everConnected = false;
  let downSince = Date.now();
  while (Date.now() < deadline) {
    let client;
    try {
      client = await IpcClient.connect(daemonSocketPath(home), 1500);
      everConnected = true;
      backoff = 1e3;
      const answer = await client.call(
        "listen",
        { pid: process.pid, ppid: process.ppid, env: pickEnv(), sessionId, timeoutMs: deadline - Date.now() },
        0
      );
      return emit(answer);
    } catch (err) {
      if (err instanceof IpcCallError && err.code !== "unavailable" && err.code !== "timeout") return 0;
      if (client) downSince = Date.now();
      const limit = everConnected ? reconnectMs : neverConnectedMs;
      const left = downSince + limit - Date.now();
      if (left <= 0) return 0;
      await sleep(Math.min(backoff, left));
      backoff = Math.min(backoff * 2, 3e4);
    } finally {
      client?.close();
    }
  }
  return 0;
}
async function runHookClient(argv) {
  const event = argv[0];
  if (!event) return 0;
  const vendorIdx = argv.indexOf("--vendor");
  const vendor = vendorIdx >= 0 && argv[vendorIdx + 1] ? argv[vendorIdx + 1] : "claude-code";
  const raw = await readStdin(5e3);
  let payload;
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return 0;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return 0;
  const record = payload;
  if (event === "listen") return runListen(record);
  let client;
  try {
    client = await IpcClient.connect(daemonSocketPath(officematesHome()), 1500);
    const answer = await client.call(
      "hook",
      {
        vendor,
        event,
        payload: record,
        via: "command",
        pid: process.pid,
        ppid: process.ppid,
        env: pickEnv()
      },
      // SessionEnd has a 1.5 s budget in Claude Code; everything else here is quick too.
      event === "SessionEnd" ? 1200 : 5e3
    );
    return emit(answer);
  } catch {
    return 0;
  } finally {
    client?.close();
  }
}
var isMain = /hook\.(m?js|ts)$/.test(process.argv[1] ?? "");
if (isMain) {
  runHookClient(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 0;
    }
  );
}
export {
  runHookClient,
  runListen
};
