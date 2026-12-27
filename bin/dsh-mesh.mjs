#!/usr/bin/env node
/**
 * dsh-mesh 统一命令行入口（一包多态 CLI）。
 *
 * 子命令：
 *   install [--dry-run] [--profile desktop]   安装/同步本机所有已装 IDE/CLI 的 MCP、插件、hook 与 daemon
 *   mcp [--profile desktop] [--kind <k>] ...  启动 MCP stdio server（转发至 lib/node/mcp-server.js）
 *   daemon [start|stop|status] [选项]         管理常驻 daemon-node（免 DSH Desktop 可独立运行）
 *   probe                                     探测本机已安装的桌面端与 CLI agent
 *   status [--profile desktop] [--dsh-home …] 查看本机 daemon、注册的 agents 与在线对端
 *   --help / -h                               显示帮助
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonAlive, ensureDaemon, readDaemonHealth, stopDaemon } from "../lib/node/ensure-daemon.mjs";
import { readNodeManifestFrom } from "../lib/node/manifest.js";
import { getWorkbench } from "../lib/node/client.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const argv = process.argv.slice(2);
const cmd = argv[0] || "help";
const rest = argv.slice(1);

const getArg = (list, name, def) => {
  const i = list.indexOf(`--${name}`);
  return i >= 0 && list[i + 1] ? list[i + 1] : def;
};

const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version || "0.0.0"; } catch { return "0.0.0"; }
})();

function printHelp() {
  console.log(`dsh-mesh v${VERSION} — LAN/tailnet multi-agent mesh CLI

用法:
  dsh-mesh install [--dry-run] [--profile desktop]
      自动检测并配置本机已安装的 IDE / CLI（Claude Code、Codex、Cursor、Antigravity、
      OpenCode、WorkBuddy、Gemini CLI 等）并拉起本机 daemon-node。

  dsh-mesh mcp [--profile desktop] [--kind <kind>] [--surface <s>] [--upstream]
      启动 MCP stdio server（供任意支持 stdio MCP 的宿主调用）。

  dsh-mesh daemon <start|stop|status> [--profile desktop] [--dsh-home ~/.dsh] [--port 45917]
      管理独立常驻的本机 daemon-node（无需启动 DSH Desktop）。

  dsh-mesh probe
      探测本机已安装的桌面端与 CLI agent 及双工/接入能力。

  dsh-mesh status [--profile desktop] [--dsh-home ~/.dsh]
      查看本机 daemon-node 健康态、已注册 agents 和在线对端。

  dsh-mesh --help | --version
`);
}

function runScript(relPath, args = []) {
  return new Promise((resolveCode) => {
    const child = spawn(process.execPath, [join(pkgRoot, relPath), ...args], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      resolveCode(code ?? 0);
    });
    child.on("error", (err) => {
      console.error(`启动失败：${err?.message ?? err}`);
      resolveCode(1);
    });
  });
}

async function cmdDaemon() {
  const action = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
  const profile = getArg(rest, "profile", process.env.MESH_PROFILE || "desktop");
  const dshHome = getArg(rest, "dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
  const port = Number(getArg(rest, "port", "45917")) || 45917;
  const profileDir = join(dshHome, "profiles", profile);
  const manifest = readNodeManifestFrom({ dshHome, profileDir });
  const socketPath = getArg(rest, "socket", manifest?.socketPath || join(profileDir, "mesh", "daemon-node.sock"));
  const activePort = Number(manifest?.port) || port;

  if (action === "start") {
    const res = await ensureDaemon({
      socketPath,
      profile,
      dshHome,
      port: activePort,
      announce: true,
      scan: true,
      log: (m) => console.log(`[daemon] ${m}`),
    });
    if (!res.ok) {
      console.error(`启动失败：${res.error || "未知原因"}`);
      return 1;
    }
    console.log(res.spawned ? `✓ 已启动 daemon-node（socket=${socketPath}）` : `✓ daemon-node 已在运行（socket=${socketPath}）`);
    return 0;
  }

  if (action === "stop") {
    const res = await stopDaemon({ socketPath, port: activePort });
    if (!res.ok) {
      console.error(`停止失败（socket 仍可连）：${socketPath}`);
      return 1;
    }
    console.log(res.stopped ? `✓ 已停止 daemon-node（pid=${res.pid}）` : "daemon-node 未在运行");
    return 0;
  }

  if (action === "status") {
    const alive = await daemonAlive(socketPath);
    const health = alive ? await readDaemonHealth(activePort) : null;
    if (!alive) {
      console.log(`offline  socket=${socketPath}（可运行 dsh-mesh daemon start 拉起）`);
      return 1;
    }
    console.log(
      `online   pid=${health?.pid ?? "?"}  version=${health?.version ?? "?"}  port=${activePort}  socket=${socketPath}`,
    );
    return 0;
  }

  console.error(`未知 daemon 子命令：${action}（可选 start | stop | status）`);
  return 2;
}

async function cmdStatus() {
  const profile = getArg(rest, "profile", process.env.MESH_PROFILE || "desktop");
  const dshHome = getArg(rest, "dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
  const profileDir = join(dshHome, "profiles", profile);
  const manifest = readNodeManifestFrom({ dshHome, profileDir });
  if (!manifest) {
    console.log(`本机节点：未发现有效 node.json（dshHome=${dshHome}, profile=${profile}）`);
    console.log("提示：可运行 dsh-mesh daemon start 或 dsh-mesh install");
    return 1;
  }
  const health = await readDaemonHealth(Number(manifest.port) || 45917);
  console.log(`本机节点：${manifest.socketPath}  port=${manifest.port ?? "?"}  version=${health?.version ?? "?"}  pid=${health?.pid ?? "?"}`);
  try {
    const wb = await getWorkbench({ socketPath: manifest.socketPath, timeoutMs: 3000 });
    const agents = Array.isArray(wb?.agents) ? wb.agents : Array.isArray(wb?.self?.agents) ? wb.self.agents : [];
    const peers = Array.isArray(wb?.peers) ? wb.peers : [];
    console.log(`本机 Agents (${agents.length}):`);
    for (const a of agents) {
      const id = a?.agentId || "?";
      const d = a?.delivery || "-";
      const p = a?.presence || "-";
      const st = a?.status || "-";
      console.log(`  - ${id}  (${d}/${p}, ${st})`);
    }
    const onlinePeers = peers.filter((p) => p?.online);
    console.log(`在线对端 (${onlinePeers.length}/${peers.length}):`);
    for (const p of peers) {
      console.log(`  - ${p?.machine || p?.id || "?"}  ${p?.online ? "online" : "offline"}  ${p?.host || ""}`);
    }
    return 0;
  } catch (err) {
    console.error(`读取工作台失败：${err?.message ?? err}`);
    return 1;
  }
}

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  printHelp();
  process.exit(0);
}
if (cmd === "--version" || cmd === "-v" || cmd === "version") {
  console.log(VERSION);
  process.exit(0);
}

let code = 0;
if (cmd === "install") {
  code = await runScript("scripts/setup-agent-mcp.mjs", rest);
} else if (cmd === "mcp") {
  code = await runScript("lib/node/mcp-server.js", rest);
} else if (cmd === "daemon") {
  code = await cmdDaemon();
} else if (cmd === "probe") {
  code = await runScript("lib/node/probe-agents.mjs", rest);
} else if (cmd === "status") {
  code = await cmdStatus();
} else {
  console.error(`未知命令：${cmd}\n`);
  printHelp();
  code = 2;
}
process.exit(code);
