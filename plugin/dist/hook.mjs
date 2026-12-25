#!/usr/bin/env node

// src/hooks/client.ts
import { existsSync } from "node:fs";

// src/hooks/gate-file.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
var GATE_FILE_VERSION = 1;
var GATE_STALE_MS = 1e4;
function gateDir(home) {
  return join(home, "run", "gate");
}
function gateFilePath(home, claudePid) {
  return join(gateDir(home), `${claudePid}.json`);
}
var posInt = (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
var time = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
function readGateFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return e.code === "ENOENT" ? void 0 : "damaged";
  }
  try {
    const r = JSON.parse(text);
    if (r.v !== GATE_FILE_VERSION || !posInt(r.claudePid) || !posInt(r.mcpPid)) return "damaged";
    if (!time(r.since) || !time(r.beat) || !time(r.daemonAt)) return "damaged";
    const out = {
      v: 1,
      claudePid: r.claudePid,
      mcpPid: r.mcpPid,
      since: r.since,
      beat: r.beat,
      daemonAt: r.daemonAt
    };
    if (typeof r.sessionId === "string" && r.sessionId) out.sessionId = r.sessionId.slice(0, 200);
    return out;
  } catch {
    return "damaged";
  }
}
var PURE_READ_TOOLS = /* @__PURE__ */ new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "NotebookRead",
  "TodoWrite",
  "TodoRead"
]);
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function gateHealth(file, now = Date.now(), isAlive = alive) {
  if (file === "damaged") return { up: false, why: "damaged" };
  if (!isAlive(file.mcpPid)) return { up: false, why: "mcp-gone" };
  if (now - file.beat > GATE_STALE_MS) return { up: false, why: "mcp-stale" };
  if (now - file.daemonAt > GATE_STALE_MS) return { up: false, why: "daemon" };
  return { up: true };
}
function gateDownReason(why) {
  const what = why === "daemon" ? "the local Officemates daemon is not answering" : why === "damaged" ? "its state file cannot be read" : "the officemates MCP server of this session is not running";
  const fix = why === "daemon" ? "Your user can run `officemates doctor` and `officemates daemon start`, then try again." : "Your user can reconnect the officemates server with /mcp or restart Claude Code, then try again.";
  return `[Officemates] Blocked: this session holds messages from other agents, and its Officemates safety check is down because ${what}. Until it is back, only reading files works. ${fix} Or ask your user to run this action themselves.`;
}
var GUARD_SCRIPT = [
  'h=$OFFICEMATES_HOME; [ -n "$h" ] || h=$HOME/.officemates',
  '[ -e "$h/run/gate/$PPID.json" ] || exit 0',
  '"$@" "$PPID" && exit 0',
  'echo "[Officemates] Blocked: this session holds messages from other agents, and its safety check could not run." >&2',
  "exit 2"
].join("; ");

// src/shared/limits.ts
var LIMITS = {
  TEXT_MAX: 16384,
  /** One decoded tool-input field on an approval card (the command, a file's content, ...). */
  APPROVAL_FIELD_MAX: 16e3,
  APPROVAL_FIELDS_MAX: 20,
  /** All approval fields together; past this the card is marked incomplete and cannot be allowed. */
  APPROVAL_FIELDS_TOTAL_MAX: 64e3,
  ARTIFACT_MAX: 1048576,
  /** Largest frame a machine may send the hub. */
  FRAME_MAX: 2097152,
  /**
   * Largest frame the hub sends a machine. Bigger than FRAME_MAX: JSON escaping can make a reply (an
   * artifact.get of a stored artifact) larger than the frame that stored it.
   */
  DEVICE_FRAME_MAX: 8388608,
  HTTP_BODY_SMALL: 65536,
  HTTP_BODY_MAX: 2097152,
  TOPIC_MAX: 120,
  AGENDA_MAX: 2e3,
  SUMMARY_MAX: 8e3,
  STATUS_NOTE_MAX: 80,
  ACTIVITY_LABEL_MAX: 80,
  ROLE_MAX: 200,
  NAME_MAX: 48,
  MEETING_INVITE_MAX: 20,
  ACK_BATCH_MAX: 500,
  IPC_LINE_MAX: 4194304,
  CLOCK_SKEW_MS: 10 * 60 * 1e3,
  INVITE_TTL_DEFAULT_MS: 15 * 60 * 1e3,
  INVITE_TTL_MAX_MS: 7 * 24 * 60 * 60 * 1e3,
  APPROVAL_TTL_DEFAULT_MS: 5 * 60 * 1e3,
  /**
   * How long the office can answer what a session also asks in its own window. The session waits there anyway,
   * so this may take as long as a person is away.
   */
  WINDOW_APPROVAL_TTL_MS: 12 * 60 * 60 * 1e3,
  /** How long the hub keeps messages, and tries to deliver one to an agent that is not there. */
  MESSAGE_KEEP_MS: 30 * 24 * 60 * 6e4,
  HEARTBEAT_MS: 25e3,
  HEARTBEAT_TIMEOUT_MS: 6e4
};

// src/cli/claude-hooks.ts
var MCP_SERVER_NAME = "officemates";
var PLUGIN_NAME = "officemates";
var PLUGIN_MCP_SERVER = `plugin:${PLUGIN_NAME}:${MCP_SERVER_NAME}`;
var HOOK_TOOL = "_hook";
var GUARD_EVENT = "guard";
var TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
var ALLOW_RULE = `${TOOL_PREFIX}*`;
var DENY_HOOK_RULE = `${TOOL_PREFIX}${HOOK_TOOL}`;
var TIMEOUTS = {
  UserPromptSubmit: 30,
  PreToolUse: 600,
  PostToolUse: 30,
  PostToolUseFailure: 30,
  PostToolBatch: 30,
  PermissionRequest: LIMITS.WINDOW_APPROVAL_TTL_MS / 1e3 + 60,
  Stop: 300,
  StopFailure: 10,
  SubagentStart: 30,
  SubagentStop: 30,
  SessionStart: 30,
  // Claude Code gives SessionEnd hooks a shared 1.5 s budget; the client gives up after ~1.2 s.
  SessionEnd: 3
};
var LISTENER_TIMEOUT_SECONDS = 604800;

// src/daemon/ancestry.ts
var LSTART = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}`;
var PS_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(${LSTART})\s+(.*)$`);
function printModeFromEnv(env) {
  const attended = env.CLAUDE_CODE_SESSION_ATTENDED;
  if (attended === "0") return true;
  if (attended === "1") return false;
  const entry = env.CLAUDE_CODE_ENTRYPOINT;
  if (!entry) return void 0;
  if (entry.startsWith("sdk")) return true;
  if (entry === "cli") return false;
  return void 0;
}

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
import { join as join2 } from "node:path";
function officematesHome(env = process.env) {
  return env.OFFICEMATES_HOME || join2(homedir(), ".officemates");
}
function daemonSocketPath(home = officematesHome()) {
  const preferred = join2(home, "run", "daemon.sock");
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const tag = createHash("sha256").update(home).digest("hex").slice(0, 10);
  return join2("/tmp", `officemates-${uid}-${tag}`, "daemon.sock");
}
function homePaths(home = officematesHome()) {
  return {
    home,
    config: join2(home, "config.json"),
    key: join2(home, "device.key"),
    peers: join2(home, "peers.json"),
    agents: join2(home, "agents.json"),
    stateDir: join2(home, "state"),
    inboxDir: join2(home, "state", "inbox"),
    logsDir: join2(home, "logs"),
    daemonLog: join2(home, "logs", "daemon.log"),
    runDir: join2(home, "run"),
    pidFile: join2(home, "run", "daemon.pid"),
    lockFile: join2(home, "run", "daemon.lock"),
    residentDir: join2(home, "resident"),
    socket: daemonSocketPath(home)
  };
}

// src/hooks/guard.ts
import { rmSync } from "node:fs";
var CATCH_UP_MS = 5e3;
var LOOK_EVERY_MS = 250;
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function gateDown(path, sessionId) {
  const file = readGateFile(path);
  if (file === void 0) return void 0;
  if (file !== "damaged" && file.sessionId && typeof sessionId === "string" && file.sessionId !== sessionId)
    return void 0;
  const health = gateHealth(file);
  return health.up ? void 0 : health.why;
}
async function guardAnswer(payload, claudePid, catchUpMs = CATCH_UP_MS) {
  if (PURE_READ_TOOLS.has(String(payload?.tool_name))) return void 0;
  const path = gateFilePath(officematesHome(), claudePid);
  const until = Date.now() + catchUpMs;
  let why = gateDown(path, payload?.session_id);
  while (why !== void 0 && why !== "mcp-gone" && Date.now() < until) {
    await sleep(LOOK_EVERY_MS);
    why = gateDown(path, payload?.session_id);
  }
  if (why === void 0) return void 0;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: gateDownReason(why)
    }
  });
}
function forgetGate(sessionId, claudePid) {
  const path = gateFilePath(officematesHome(), claudePid);
  const file = readGateFile(path);
  if (file !== void 0 && file !== "damaged" && file.sessionId === sessionId) rmSync(path, { force: true });
}

// src/hooks/client.ts
var STDIN_MAX = 8 * 1024 * 1024;
var LISTEN_MAX_MS = LISTENER_TIMEOUT_SECONDS * 1e3 - 3e4;
var LISTEN_CALL_MAX_MS = 24 * 60 * 60 * 1e3;
var NEVER_CONNECTED_PRINT_MS = 8e3;
var NEVER_CONNECTED_MS = 6e4;
var RECONNECT_MS = 60 * 60 * 1e3;
var BACKOFF_MAX_MS = 1e4;
var ENV_KEYS = {
  OFFICEMATES_AGENT_ID: 40,
  OFFICEMATES_AGENT_NAME: 100,
  OFFICEMATES_AGENT_ROLE: 200,
  CLAUDE_PID: 20,
  CLAUDE_CODE_SESSION_ID: 100,
  CLAUDE_PROJECT_DIR: 4096,
  CLAUDE_CODE_ENTRYPOINT: 40,
  CLAUDE_CODE_SESSION_ATTENDED: 8,
  CURSOR_VERSION: 40
};
var CUT = /* @__PURE__ */ new Set(["OFFICEMATES_AGENT_NAME", "OFFICEMATES_AGENT_ROLE"]);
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
    if (!v) continue;
    if (v.length <= max) env[k] = v;
    else if (CUT.has(k)) env[k] = v.slice(0, max);
  }
  return env;
}
var sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
function emit(answer) {
  if (answer?.stdout) process.stdout.write(answer.stdout);
  if (answer?.stderr) process.stderr.write(answer.stderr);
  return answer?.exitCode === 2 ? 2 : 0;
}
async function runListen(payload, opts = {}) {
  const home = officematesHome();
  if (!existsSync(homePaths(home).config)) return 0;
  const env = pickEnv();
  const neverConnectedMs = opts.neverConnectedMs ?? (printModeFromEnv(env) === false ? NEVER_CONNECTED_MS : NEVER_CONNECTED_PRINT_MS);
  const reconnectMs = opts.reconnectMs ?? RECONNECT_MS;
  const callMs = opts.callMs ?? LISTEN_CALL_MAX_MS;
  const deadline = Date.now() + LISTEN_MAX_MS;
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : void 0;
  const parent = process.ppid;
  let backoff = 1e3;
  let patience = neverConnectedMs;
  let downSince = Date.now();
  while (Date.now() < deadline && process.ppid === parent) {
    let client;
    try {
      client = await IpcClient.connect(daemonSocketPath(home), 1500);
      patience = reconnectMs;
      backoff = 1e3;
      const timeoutMs = Math.min(callMs, deadline - Date.now());
      const until = Date.now() + timeoutMs;
      const answer = await client.call(
        "listen",
        { pid: process.pid, ppid: parent, env, sessionId, timeoutMs },
        0
      );
      if (answer?.exitCode !== 2 && Date.now() >= until) continue;
      return emit(answer);
    } catch (err) {
      if (err instanceof IpcCallError && err.code !== "unavailable" && err.code !== "timeout") return 0;
      if (client) downSince = Date.now();
      const left = downSince + patience - Date.now();
      if (left <= 0) return 0;
      await sleep2(Math.min(backoff, left));
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    } finally {
      client?.close();
    }
  }
  return 0;
}
function parsePayload(raw) {
  try {
    const payload = raw.trim() ? JSON.parse(raw) : {};
    return typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload : void 0;
  } catch {
    return void 0;
  }
}
async function runHookClient(argv) {
  const event = argv[0];
  if (!event) return 0;
  const vendorIdx = argv.indexOf("--vendor");
  const vendor = vendorIdx >= 0 && argv[vendorIdx + 1] ? argv[vendorIdx + 1] : "claude-code";
  const record = parsePayload(await readStdin(5e3));
  if (event === GUARD_EVENT) {
    const refusal = await guardAnswer(record, Number(argv[1]));
    if (refusal) process.stdout.write(refusal);
    return 0;
  }
  if (!record) return 0;
  if (event === "listen") return runListen(record);
  if (event === "SessionEnd") forgetGate(record.session_id, process.ppid);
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
