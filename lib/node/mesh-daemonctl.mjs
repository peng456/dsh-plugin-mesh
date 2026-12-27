#!/usr/bin/env node
/**
 * MCP daemon 的手动控制（不用等会话触发）。
 *
 *   node mesh-daemonctl.mjs status
 *   node mesh-daemonctl.mjs start [--identity CC_desktop_code] [--kind claude-code]
 *   node mesh-daemonctl.mjs stop  [--identity … | --all]
 *
 * 为什么需要：daemon 平时由 shim 按需拉起（会话启动时）。想预热、或想手动
 * 停掉一个卡住的 daemon 时，没有入口只能靠 pgrep/kill。
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveMeshPaths } from "./paths.mjs";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const cmd = String(argv[0] ?? "status");
const paths = resolveMeshPaths({ argv });
const profile = paths.profile;
const kind = arg("kind", "claude-code");
const identity = String(arg("identity", process.env.MESH_AGENT_TYPE || "CC_desktop_code")).replace(/[^A-Za-z0-9._-]/g, "_");
const dshHome = paths.dshHome;
const meshDir = paths.meshRoot;
const socketPath = join(meshDir, `mcp-daemon-${kind}-${identity}.sock`);
const statusPath = socketPath.replace(/\.sock$/, ".json");
const dir = dirname(fileURLToPath(import.meta.url));

const alive = (sock) =>
  new Promise((resolve) => {
    const s = createConnection(sock);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });

function readStatus(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function listStatuses() {
  try {
    return readdirSync(meshDir)
      .filter((f) => /^mcp-daemon-.*\.json$/.test(f))
      .map((f) => readStatus(join(meshDir, f)))
      .filter(Boolean);
  } catch {
    return [];
  }
}

const ago = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - Number(ms || 0)) / 1000));
  if (!Number.isFinite(s)) return "-";
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

async function start() {
  if (await alive(socketPath)) {
    console.log(`已在运行：${identity}（${socketPath}）`);
    return 0;
  }
  const homeArgs = paths.meshHome ? ["--mesh-home", paths.meshHome] : ["--dsh-home", dshHome];
  const child = spawn(process.execPath, [join(dir, "mcp-daemon.mjs"), "--profile", profile, "--kind", kind, ...homeArgs, "--socket", socketPath], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, MESH_AGENT_TYPE: identity },
  });
  child.unref();
  for (let i = 0; i < 60; i += 1) {
    if (await alive(socketPath)) {
      console.log(`已启动：${identity} pid=${child.pid}`);
      return 0;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  console.error(`启动失败：3 秒内 ${socketPath} 不可连（看 stderr / 手动跑 mcp-daemon.mjs）`);
  return 1;
}

function stopOne(st) {
  try {
    process.kill(Number(st.pid), "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

async function stop() {
  const targets = String(arg("all", "")) === "true" || argv.includes("--all") ? listStatuses() : [readStatus(statusPath)].filter(Boolean);
  if (!targets.length) {
    console.log("没有在运行的 daemon（没有状态文件）");
    return 0;
  }
  for (const st of targets) {
    const ok = stopOne(st);
    console.log(`${ok ? "已发送停止" : "停止失败（进程可能已退出）"}：${st.identity} pid=${st.pid}`);
    // 收尾：daemon 退出时会自己删状态文件；这里兜底清掉残留 socket/lock
    for (const f of [st.socket, st.socket?.replace(/\.sock$/, ".lock")]) {
      if (!f) continue;
      try {
        unlinkSync(f);
      } catch {
        /* 已不在 */
      }
    }
    try {
      unlinkSync(st.socket?.replace(/\.sock$/, ".json"));
    } catch {
      /* 已不在 */
    }
  }
  return 0;
}

async function status() {
  const rows = listStatuses();
  if (!rows.length) {
    console.log("没有 daemon 在运行（会话首次加载 MCP 时会自动拉起，或用 start 预热）");
    return 0;
  }
  for (const st of rows) {
    const up = await alive(st.socket);
    console.log(
      [
        `identity=${st.identity}`,
        `pid=${st.pid}`,
        up ? "socket=可连" : "socket=不可连（状态可能过期）",
        `sessions=${st.sessions}`,
        `requests=${st.requests}`,
        `最近活动=${ago(st.lastActivity)}前`,
        `运行=${ago(st.startedAt)}`,
      ].join("  "),
    );
  }
  return 0;
}

const code = cmd === "start" ? await start() : cmd === "stop" ? await stop() : await status();
process.exit(code);
