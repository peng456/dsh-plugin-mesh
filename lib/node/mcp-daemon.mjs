#!/usr/bin/env node
/**
 * mesh MCP daemon —— 长驻的上游 MCP server 管理 + 多会话复用（瘦 shim 架构）。
 *
 * 会话 A ──stdio── shim ──UDS──┐
 * 会话 B ──stdio── shim ──UDS──┼── daemon ──stdio── mcp-server.js --upstream
 * 会话 C ──stdio── shim ──UDS──┘
 *
 * 为什么：Claude/Code 每个会话 spawn 一个 stdio MCP server（实测同时 8 个），
 * 每个都自己注册/探活。改成共享后同身份的多个会话共用一个上游进程。
 *
 * 多路复用：shim 的请求 id 改写成 `c<conn>:<type>:<id>`，响应按前缀送回。
 * 无 id 的通知广播给该池所有 shim。故障时可 MESH_MCP_DIRECT=1 绕过 daemon。
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startUdsServer } from "./uds-channel.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const profile = arg("profile", "desktop");
const kind = arg("kind", "claude-code");
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(process.env.HOME || "", ".dsh"));
const socketPath = arg("socket", join(dshHome, "profiles", profile, "mesh", `mcp-daemon-${kind}.sock`));
const IDLE_MS = Number(arg("idle-ms", 15 * 60_000));
const upstreamPath = join(dirname(fileURLToPath(import.meta.url)), "mcp-server.js");
const childArgs = ["--upstream", ...argv.filter((a, i) => a !== "--socket" && argv[i - 1] !== "--socket")];

const pools = new Map(); // key -> { child, conns:Set<conn> }
const connsBySend = new Map(); // send 函数 -> conn
let nextConnId = 1;
let lastActivity = Date.now();
let sawShim = false;

function poolKey(env) {
  return JSON.stringify({ profile, kind, surface: env.MESH_AGENT_TYPE || "", entry: env.CLAUDE_CODE_ENTRYPOINT || "" });
}

function ensureChild(key, env) {
  const hit = pools.get(key);
  if (hit && hit.child.exitCode === null) return hit;
  const child = spawn(process.execPath, [upstreamPath, ...childArgs], {
    env: { ...process.env, ...env, MESH_MCP_UPSTREAM: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pool = { child, conns: new Set() };
  pools.set(key, pool);
  createInterface({ input: child.stdout }).on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { return; }
    const id = msg && typeof msg.id === "string" ? msg.id : "";
    const m = /^c(\d+):(s|n):(.*)$/s.exec(id);
    if (m) {
      const cid = Number(m[1]);
      const origId = m[2] === "n" ? Number(m[3]) : m[3];
      const conn = [...pool.conns].find((c) => c.id === cid);
      if (conn) {
        msg.id = origId;
        try { conn.send({ type: "line", data: JSON.stringify(msg) }); } catch {}
      }
      return;
    }
    // 无 id / 非本池：通知广播给这一池的所有 shim
    for (const c of pool.conns) {
      try { c.send({ type: "line", data: t }); } catch {}
    }
  });
  child.on("exit", () => {
    if (pools.get(key)?.child === child) pools.delete(key);
  });
  return pool;
}

startUdsServer({
  socketPath,
  log: () => {},
  onMessage: (msg, ctx) => {
    lastActivity = Date.now();
    let conn = connsBySend.get(ctx.send);
    if (!conn) {
      if (!msg || msg.type !== "hello") return { ok: false, error: "先发 hello" };
      conn = { id: nextConnId++, send: ctx.send, pool: null, pending: new Map() };
      connsBySend.set(ctx.send, conn);
      sawShim = true;
    }
    if (msg.type === "hello") {
      const env = msg.env && typeof msg.env === "object" ? msg.env : {};
      const key = poolKey(env);
      const pool = ensureChild(key, env);
      conn.pool = pool;
      conn.key = key;
      pool.conns.add(conn);
      return { ok: true, session: conn.id, pid: pool.child.pid };
    }
    if (msg.type === "bye") {
      conn.pool?.conns.delete(conn);
      connsBySend.delete(ctx.send);
      return { ok: true };
    }
    if (msg.type === "line" && conn.pool) {
      let line = String(msg.data ?? "");
      try {
        const req = JSON.parse(line);
        if (req && req.id !== undefined) {
          const key = req.id;
          const childId = `c${conn.id}:${typeof key === "number" ? "n" : "s"}:${key}`;
          conn.pending.set(childId, key);
          req.id = childId;
          line = JSON.stringify(req);
        }
      } catch {
        /* 非 JSON：原样转发 */
      }
      try {
        conn.pool.child.stdin.write(line + "\n");
      } catch {
        return { ok: false, error: "上游不可写" };
      }
      return { ok: true };
    }
    return { ok: false, error: "未知帧" };
  },
});

setInterval(() => {
  if (!sawShim) return;
  if (Date.now() - lastActivity < IDLE_MS) return;
  for (const p of pools.values()) {
    try { p.child.kill("SIGTERM"); } catch {}
  }
  process.exit(0);
}, 30_000).unref?.();
