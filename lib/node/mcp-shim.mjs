#!/usr/bin/env node
/**
 * MCP 瘦 shim：把会话的 stdio 原样桥接到长驻 daemon。
 *
 * - socket 按身份区分（MESH_AGENT_TYPE / CLAUDE_CODE_ENTRYPOINT）：同身份的会话
 *   共用一个 daemon，不同身份各一个；
 * - daemon 不在就拉起（detached，跟随用户会话存活）；
 * - daemon 连不上 → 退化成本地直连（mcp-server.js --upstream），保证 MCP 能起来；
 * - MESH_MCP_DIRECT=1 → 完全绕过 daemon（在 mcp-server.js 里判断）。
 */
import { spawn } from "node:child_process";
import { openSync, closeSync, unlinkSync, statSync, readFileSync, mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFrame, decodeFrames } from "./uds.js";
import { resolveMeshPaths } from "./paths.mjs";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const paths = resolveMeshPaths({ argv });
const profile = paths.profile;
const kind = arg("kind", "claude-code");
const dshHome = paths.dshHome;
const safe = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");
const identity = safe(process.env.MESH_AGENT_TYPE || process.env.CLAUDE_CODE_ENTRYPOINT || "default");
const socketPath = join(paths.meshRoot, `mcp-daemon-${kind}-${identity}.sock`);
const dir = dirname(fileURLToPath(import.meta.url));

// 拉起 daemon 的选主锁：同时开三个会话时，只能有一个 shim 去 spawn，
// 否则每个都 spawn 一个，后起的会把先起的 socket 文件 unlink 掉（前者变孤儿）。
const lockPath = socketPath.replace(/\.sock$/, ".lock");
function tryLock() {
  try {
    mkdirSync(paths.meshRoot, { recursive: true });
    closeSync(openSync(lockPath, "wx"));
    return true;
  } catch {
    return false;
  }
}
function lockStale() {
  try {
    return Date.now() - statSync(lockPath).mtimeMs > 5000;
  } catch {
    return true;
  }
}
function releaseLock() {
  try {
    unlinkSync(lockPath);
  } catch {
    /* 已不在 */
  }
}

function spawnDaemon() {
  try {
    const homeArgs = paths.meshHome ? ["--mesh-home", paths.meshHome] : ["--dsh-home", dshHome];
    const child = spawn(
      process.execPath,
      [join(dir, "mcp-daemon.mjs"), "--profile", profile, "--kind", kind, ...homeArgs, "--socket", socketPath],
      { detached: true, stdio: "ignore", env: process.env },
    );
    child.unref();
  } catch {
    /* 起不来就退化直连 */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectDaemon() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const sock = await new Promise((resolve) => {
      const s = createConnection(socketPath);
      s.once("connect", () => resolve(s));
      s.once("error", () => resolve(null));
    });
    if (sock) {
      releaseLock();
      return sock;
    }
    if (attempt === 0) {
      if (tryLock()) spawnDaemon();
      else if (lockStale() && tryLock()) spawnDaemon(); // 上次没清干净
    }
    await sleep(50);
  }
  return null;
}

function runDirect() {
  const child = spawn(process.execPath, [join(dir, "mcp-server.js"), "--upstream", ...argv], {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.on("exit", (code) => process.exit(code ?? 0));
}

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || ""; } catch { return ""; }
})();

/** 连到一个版本匹配的 daemon；旧版本（或没回版本号）→ 杀旧进程、重拉新的。 */
async function connectHealthy() {
  for (let i = 0; i < 3; i += 1) {
    const s = await connectDaemon();
    if (!s) return null;
    const hello = await new Promise((resolve) => {
      let b = Buffer.alloc(0);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        s.removeListener("data", onData);
        s.removeListener("close", onClose);
        resolve(v);
      };
      const timer = setTimeout(() => finish({ timeout: true }), 1500);
      const onData = (chunk) => {
        b = Buffer.concat([b, chunk]);
        const { messages, rest } = decodeFrames(b);
        b = rest;
        for (const m of messages) {
          if (m && typeof m === "object" && m.pid !== undefined) { finish(m); break; }
        }
      };
      const onClose = () => finish({ closed: true });
      s.on("data", onData);
      s.once("close", onClose);
      s.write(encodeFrame({ type: "hello", version: VERSION }));
    });
    if (hello && hello.version === VERSION) {
      s.removeAllListeners("close");
      s.removeAllListeners("error");
      return s;
    }
    // 旧版本 daemon（或握手失败）：杀掉它，让下一轮重新 spawn（否则会一直用旧代码）。
    if (hello && hello.pid) {
      try { process.kill(hello.pid, "SIGTERM"); } catch { /* 已退出 */ }
    }
    try { s.destroy(); } catch { /* ignore */ }
    await sleep(250);
    releaseLock();
  }
  return null;
}

// ── 连接管理：断线重连（0.5.118）────────────────────────────────────────
// 旧版：daemon 断线 → shim 直接 process.exit(0)，宿主看到的 MCP server 就死了
// （Claude/Codex 不会自动重拉）。现在：断线后指数退避重连 / 重新拉起 daemon，
// 期间进来的 stdin 行先排队，重连成功再发；一直重连不上才落回 --upstream 直连。
const pendingLines = [];
let currentSock = null;
let ended = false;
let reconnecting = false;
let directStarted = false;
const MAX_QUEUE = 500;

function writeLine(line) {
  const s = currentSock;
  if (!s) {
    if (pendingLines.length < MAX_QUEUE) pendingLines.push(line);
    else process.stderr.write("mesh MCP shim：断线队列已满，丢弃最早一行\n");
    return;
  }
  try {
    s.write(encodeFrame({ type: "line", data: line }));
  } catch {
    pendingLines.push(line);
    dropSocket(s);
  }
}

function startDirect(why = "") {
  if (directStarted || ended) return;
  directStarted = true;
  process.stderr.write(`mesh MCP shim：${why || "daemon 不可用"}，退化到 --upstream 直连\n`);
  const child = spawn(process.execPath, [join(dir, "mcp-server.js"), "--upstream", ...argv], {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });
  child.stdout.pipe(process.stdout);
  // 排队的行逐条送给直连子进程（和之后 stdin 继续来的行）。
  while (pendingLines.length) {
    const line = pendingLines.shift();
    try { child.stdin.write(line + "\n"); } catch { break; }
  }
  forwardLine = (line) => {
    try { child.stdin.write(line + "\n"); } catch { /* 子进程已退 */ }
  };
  child.on("exit", (code) => {
    // 客户端 stdin 还开着时子进程退出：告诉调用方（stdout 关闭 = MCP 断开）。
    try { child.stdin.end(); } catch {}
    process.exit(code ?? 0);
  });
  rl.on("close", () => { try { child.stdin.end(); } catch {} });
}

function dropSocket(sock) {
  if (currentSock !== sock) return;
  currentSock = null;
  try { sock.destroy(); } catch { /* ignore */ }
  if (ended) return;
  scheduleReconnect();
}

async function scheduleReconnect() {
  if (reconnecting || ended || directStarted) return;
  reconnecting = true;
  process.stderr.write("mesh MCP shim：与 daemon 的连接断了，重连中…\n");
  for (let attempt = 0; attempt < 40 && !ended; attempt += 1) {
    await sleep(Math.min(200 * Math.pow(1.5, attempt), 3000));
    let s = null;
    try { s = await connectHealthy(); } catch { s = null; }
    if (s) {
      reconnecting = false;
      attach(s);
      return;
    }
  }
  reconnecting = false;
  if (!ended) startDirect("重连 40 次仍失败");
}

function attach(sock) {
  currentSock = sock;
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const { messages, rest } = decodeFrames(buf);
    buf = rest;
    for (const msg of messages) {
      if (msg && msg.type === "line" && typeof msg.data === "string") {
        process.stdout.write(msg.data + "\n");
      }
    }
  });
  sock.on("close", () => dropSocket(sock));
  sock.on("error", () => dropSocket(sock));
  forwardLine = (line) => {
    if (currentSock !== sock) {
      if (pendingLines.length < MAX_QUEUE) pendingLines.push(line);
      return;
    }
    try {
      sock.write(encodeFrame({ type: "line", data: line }));
    } catch {
      pendingLines.push(line);
      dropSocket(sock);
    }
  };
  // 重连成功后把断线期间排队的请求行按原顺序发出去（id 未变，宿主仍能对上）。
  while (pendingLines.length && currentSock === sock) {
    const line = pendingLines.shift();
    try { sock.write(encodeFrame({ type: "line", data: line })); } catch { pendingLines.unshift(line); break; }
  }
}

let forwardLine = (line) => writeLine(line);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim()) forwardLine(line);
});
rl.on("close", () => {
  ended = true;
  if (currentSock) {
    try { currentSock.write(encodeFrame({ type: "bye" })); } catch { /* 已断 */ }
  }
  // 给 daemon 一点时间收 bye 帧（原来立刻 exit，大部分时候 bye 写不出去）。
  setTimeout(() => process.exit(0), 50);
});

const sock = await connectHealthy();
if (!sock) {
  startDirect("连不上 daemon");
} else {
  attach(sock);
}
