#!/usr/bin/env node
/**
 * mesh MCP daemon —— 一个身份一份实现，多会话直接复用（不再 spawn 子进程）。
 *
 *   会话 A ──stdio── shim ──UDS──┐
 *   会话 B ──stdio── shim ──UDS──┼── daemon（进程内跑 mcp-core）──▶ 节点
 *   会话 C ──stdio── shim ──UDS──┘
 *
 * 每个 daemon 只服务一个身份（profile/kind + MESH_AGENT_TYPE/entrypoint）：
 * 身份不同 socket 名不同，shim 各自拉起各自的 daemon。响应用 core 的
 * withWriter() 绑定到发起请求的那条 shim 连接。
 *
 * 空闲 2 小时没有请求就退出（socket 文件留待下次启动时清理）。
 */
import { join, dirname } from "node:path";
import { mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { startUdsServer } from "./uds-channel.js";
import { withWriter, handle } from "./mcp-core.mjs";
import { resolveMeshPaths } from "./paths.mjs";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const paths = resolveMeshPaths({ argv });
const profile = paths.profile;
const kind = arg("kind", "claude-code");
const safe = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");
const identity = safe(process.env.MESH_AGENT_TYPE || process.env.CLAUDE_CODE_ENTRYPOINT || "default");
const socketPath = arg("socket", join(paths.meshRoot, `mcp-daemon-${kind}-${identity}.sock`));
mkdirSync(dirname(socketPath), { recursive: true });
const IDLE_MS = Number(arg("idle-ms", 2 * 60 * 60_000));
const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || ""; } catch { return ""; }
})();

// 防双开：socket 已经能被连上就说明另一个 daemon 活着 —— 直接退出。
// （startUdsServer 会先 unlink 旧 socket；若两个 daemon 同时进来，后起的会把
//   先起的 socket 抢走，先起的变成连不上的孤儿，所以必须先探测再监听。）
function socketAlive() {
  return new Promise((resolve) => {
    const s = createConnection(socketPath);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}
if (await socketAlive()) {
  process.exit(0);
}

let lastActivity = Date.now();
const startedAt = Date.now();
const statsPath = socketPath.replace(/\.sock$/, ".json");
/** 连接：send 函数 → 最近一次活动时间（uds-channel 不暴露 close 通知，按时间窗估算）。 */
const conns = new Map();
let requests = 0;
function activeSessions(now = Date.now()) {
  let n = 0;
  for (const last of conns.values()) if (now - last < 10 * 60_000) n += 1;
  return n;
}
function flushStats() {
  try {
    mkdirSync(dirname(statsPath), { recursive: true });
    writeFileSync(
      statsPath,
      JSON.stringify({
        pid: process.pid,
        profile,
        kind,
        identity,
        socket: socketPath,
        startedAt,
        lastActivity,
        sessions: activeSessions(),
        totalSessions: conns.size,
        requests,
        at: Date.now(),
      }),
      { mode: 0o600 },
    );
  } catch {
    /* 状态写不进去不影响服务 */
  }
}
flushStats();
setInterval(flushStats, 5000).unref?.();
process.on("exit", () => {
  try {
    unlinkSync(statsPath);
  } catch {
    /* 已不在 */
  }
});

startUdsServer({
  socketPath,
  log: () => {},
  onMessage: (msg, ctx) => {
    lastActivity = Date.now();
    if (!msg || typeof msg !== "object") return { ok: false, error: "空帧" };
    if (typeof msg.type === "string" && msg.type !== "line") {
      // 任何 hello / bye 都算这条连接的活动
      conns.set(ctx.send, Date.now());
    }
    if (msg.type === "hello") {
      flushStats();
      return { ok: true, pid: process.pid, socket: socketPath, version: VERSION };
    }
    if (msg.type === "line") {
      conns.set(ctx.send, Date.now());
      requests += 1;
      if (requests % 20 === 0) flushStats();
      const send = ctx.send;
      const writer = (line) => {
        try {
          send({ type: "line", data: String(line).replace(/\n$/, "") });
        } catch {
          /* 连接断了：丢弃这一次输出 */
        }
      };
      let req;
      try {
        req = JSON.parse(String(msg.data ?? ""));
      } catch {
        return { ok: true };
      }
      // 每个请求在"这条连接"的写出上下文里跑；core 内部的 write 走 ALS。
      withWriter(writer, () => handle(req));
      return { ok: true };
    }
    if (msg.type === "bye") return { ok: true };
    return { ok: false, error: "未知帧" };
  },
});

setInterval(() => {
  // 只按"多久没有请求"决定退出：会话可能长时间安静地挂着，不能因此把它踢掉。
  if (Date.now() - lastActivity < IDLE_MS) return;
  process.exit(0);
}, 60_000).unref?.();
