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
import { join } from "node:path";
import { startUdsServer } from "./uds-channel.js";
import { withWriter, handle } from "./mcp-core.mjs";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(process.env.HOME || "", ".dsh"));
const profile = arg("profile", "desktop");
const kind = arg("kind", "claude-code");
const safe = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");
const identity = safe(process.env.MESH_AGENT_TYPE || process.env.CLAUDE_CODE_ENTRYPOINT || "default");
const socketPath = arg("socket", join(dshHome, "profiles", profile, "mesh", `mcp-daemon-${kind}-${identity}.sock`));
const IDLE_MS = Number(arg("idle-ms", 2 * 60 * 60_000));

let lastActivity = Date.now();

startUdsServer({
  socketPath,
  log: () => {},
  onMessage: (msg, ctx) => {
    lastActivity = Date.now();
    if (!msg || typeof msg !== "object") return { ok: false, error: "空帧" };
    if (msg.type === "hello") {
      return { ok: true, pid: process.pid, socket: socketPath };
    }
    if (msg.type === "line") {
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
