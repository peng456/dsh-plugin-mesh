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
import { openSync, closeSync, unlinkSync, statSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFrame, decodeFrames } from "./uds.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const profile = arg("profile", "desktop");
const kind = arg("kind", "claude-code");
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(process.env.HOME || "", ".dsh"));
const safe = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");
const identity = safe(process.env.MESH_AGENT_TYPE || process.env.CLAUDE_CODE_ENTRYPOINT || "default");
const socketPath = join(dshHome, "profiles", profile, "mesh", `mcp-daemon-${kind}-${identity}.sock`);
const dir = dirname(fileURLToPath(import.meta.url));

// 拉起 daemon 的选主锁：同时开三个会话时，只能有一个 shim 去 spawn，
// 否则每个都 spawn 一个，后起的会把先起的 socket 文件 unlink 掉（前者变孤儿）。
const lockPath = socketPath.replace(/\.sock$/, ".lock");
function tryLock() {
  try {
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
    const child = spawn(
      process.execPath,
      [join(dir, "mcp-daemon.mjs"), "--profile", profile, "--kind", kind, "--dsh-home", dshHome, "--socket", socketPath],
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

const sock = await connectHealthy();
if (!sock) {
  runDirect();
} else {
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
  sock.on("close", () => process.exit(0));
  sock.on("error", () => process.exit(0));
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (line.trim()) sock.write(encodeFrame({ type: "line", data: line }));
  });
  process.stdin.on("end", () => {
    try {
      sock.write(encodeFrame({ type: "bye" }));
    } catch {
      /* 已断 */
    }
    process.exit(0);
  });
}
